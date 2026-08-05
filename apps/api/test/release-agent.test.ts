import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url));
const agentScript = join(repositoryRoot, 'scripts/wb-release-agent.sh');
const appImage = `ghcr.io/ubbcou/weibo-video-relay-app@sha256:${'a'.repeat(64)}`;
const edgeImage = `ghcr.io/ubbcou/weibo-video-relay-edge@sha256:${'b'.repeat(64)}`;

describe('signed production release agent', () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
    );
  });

  it('verifies a new intent in observe mode without changing production', async () => {
    const fixture = await createFixture(42, 1);

    await runAgent(fixture, 'reconcile', { DEPLOYMENT_MODE: 'observe' });

    const observed = JSON.parse(
      await readFile(join(fixture.stateDirectory, 'observed.json'), 'utf8'),
    ) as { runId: number; appImage: string };
    expect(observed).toMatchObject({ runId: 42, appImage });
    await expect(readFile(fixture.deployLog, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const verificationLog = await readFile(fixture.toolLog, 'utf8');
    await runAgent(fixture, 'reconcile', { DEPLOYMENT_MODE: 'observe' });
    expect(await readFile(fixture.toolLog, 'utf8')).toBe(verificationLog);
  });

  it('rejects an intent when its keyless signature identity cannot be verified', async () => {
    const fixture = await createFixture(42, 1);

    await expect(
      runAgent(fixture, 'reconcile', {
        DEPLOYMENT_MODE: 'observe',
        FAKE_COSIGN_FAIL: '1',
      }),
    ).rejects.toMatchObject({ code: 1 });
    await expect(
      readFile(join(fixture.stateDirectory, 'observed.json'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects signed content whose sequence does not match its immutable tag', async () => {
    const fixture = await createFixture(42, 1);
    await writeFile(fixture.intentFile, `${JSON.stringify(createIntent(43, 1))}\n`);

    await expect(
      runAgent(fixture, 'reconcile', { DEPLOYMENT_MODE: 'observe' }),
    ).rejects.toMatchObject({ code: 1 });
    await expect(
      readFile(join(fixture.stateDirectory, 'observed.json'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('deploys immutable image digests and records the verified current release', async () => {
    const fixture = await createFixture(42, 1);

    await runAgent(fixture, 'reconcile', { DEPLOYMENT_MODE: 'apply' });

    const current = JSON.parse(
      await readFile(join(fixture.stateDirectory, 'current.json'), 'utf8'),
    ) as { runId: number; edgeImage: string };
    expect(current).toMatchObject({ runId: 42, edgeImage });
    expect(await readFile(fixture.deployLog, 'utf8')).toContain(`${appImage}|${edgeImage}`);
  });

  it('restores the current verified release when a new deployment fails', async () => {
    const fixture = await createFixture(42, 1);
    const previousIntent = createIntent(41, 1, {
      appImage: `ghcr.io/ubbcou/weibo-video-relay-app@sha256:${'d'.repeat(64)}`,
      edgeImage: `ghcr.io/ubbcou/weibo-video-relay-edge@sha256:${'e'.repeat(64)}`,
    });
    await writeFile(
      join(fixture.stateDirectory, 'current.json'),
      `${JSON.stringify(previousIntent)}\n`,
    );

    await expect(
      runAgent(fixture, 'reconcile', {
        DEPLOYMENT_MODE: 'apply',
        FAIL_APP_REF: appImage,
      }),
    ).rejects.toMatchObject({ code: 1 });

    const current = JSON.parse(
      await readFile(join(fixture.stateDirectory, 'current.json'), 'utf8'),
    ) as { runId: number };
    expect(current.runId).toBe(41);
    const deployments = (await readFile(fixture.deployLog, 'utf8')).trim().split('\n');
    expect(deployments).toHaveLength(2);
    expect(deployments[0]).toContain(appImage);
    expect(deployments[1]).toContain(previousIntent.appImage);
    await expect(
      readFile(join(fixture.stateDirectory, 'failed-42-1.json'), 'utf8'),
    ).resolves.toContain('"runId":42');
  });

  it('rolls back only to the locally recorded previous verified release', async () => {
    const fixture = await createFixture(43, 1);
    const currentIntent = createIntent(42, 1);
    const previousIntent = createIntent(41, 1, {
      appImage: `ghcr.io/ubbcou/weibo-video-relay-app@sha256:${'d'.repeat(64)}`,
      edgeImage: `ghcr.io/ubbcou/weibo-video-relay-edge@sha256:${'e'.repeat(64)}`,
    });
    await writeFile(
      join(fixture.stateDirectory, 'current.json'),
      `${JSON.stringify(currentIntent)}\n`,
    );
    await writeFile(
      join(fixture.stateDirectory, 'previous.json'),
      `${JSON.stringify(previousIntent)}\n`,
    );

    await runAgent(fixture, 'rollback', { DEPLOYMENT_MODE: 'apply' });

    const current = JSON.parse(
      await readFile(join(fixture.stateDirectory, 'current.json'), 'utf8'),
    ) as { runId: number };
    const previous = JSON.parse(
      await readFile(join(fixture.stateDirectory, 'previous.json'), 'utf8'),
    ) as { runId: number };
    expect(current.runId).toBe(41);
    expect(previous.runId).toBe(42);
  });

  it('reports the configured systemd mode when status is run directly', async () => {
    const fixture = await createFixture(42, 1);
    await writeFile(fixture.agentEnvironmentFile, 'DEPLOYMENT_MODE=apply\n');

    const { stdout } = await runAgent(fixture, 'status', {});

    expect(JSON.parse(stdout)).toMatchObject({ mode: 'apply' });
  });

  async function createFixture(runId: number, runAttempt: number) {
    const root = await mkdtemp(join(tmpdir(), 'wb-release-agent-'));
    temporaryDirectories.push(root);
    const binDirectory = join(root, 'bin');
    const stateDirectory = join(root, 'state');
    const intentFile = join(root, 'deployment-intent.json');
    const tagsFile = join(root, 'tags.txt');
    const environmentFile = join(root, 'production.env');
    const agentEnvironmentFile = join(root, 'agent.env');
    const deployLog = join(root, 'deploy.log');
    const toolLog = join(root, 'tools.log');
    const deployScript = join(binDirectory, 'deploy-production');
    await mkdir(binDirectory);
    await mkdir(stateDirectory);
    await writeFile(intentFile, `${JSON.stringify(createIntent(runId, runAttempt))}\n`);
    await writeFile(tagsFile, `production-${runId}-${runAttempt}\n`);
    await writeFile(environmentFile, 'APP_DOMAIN=wb.ifnet.top\n');

    await writeExecutable(
      join(binDirectory, 'oras'),
      `#!/bin/sh
set -eu
case "$1:$2" in
  repo:tags) cat "$FAKE_TAGS_FILE" ;;
  resolve:*) printf 'sha256:%s\\n' '${'c'.repeat(64)}' ;;
  pull:--output) mkdir -p "$3"; cp "$FAKE_INTENT_FILE" "$3/deployment-intent.json" ;;
  *) exit 2 ;;
esac
`,
    );
    await writeExecutable(
      join(binDirectory, 'cosign'),
      `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_TOOL_LOG"
[ "\${FAKE_COSIGN_FAIL:-0}" != 1 ]
`,
    );
    await writeExecutable(
      join(binDirectory, 'docker'),
      `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_TOOL_LOG"
`,
    );
    await writeExecutable(
      deployScript,
      `#!/bin/sh
set -eu
printf '%s|%s\\n' "$APP_IMAGE_REF" "$EDGE_IMAGE_REF" >> "$FAKE_DEPLOY_LOG"
[ "$APP_IMAGE_REF" != "\${FAIL_APP_REF:-}" ]
`,
    );

    return {
      stateDirectory,
      intentFile,
      tagsFile,
      environmentFile,
      agentEnvironmentFile,
      deployLog,
      toolLog,
      deployScript,
      oras: join(binDirectory, 'oras'),
      cosign: join(binDirectory, 'cosign'),
      docker: join(binDirectory, 'docker'),
    };
  }

  async function runAgent(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    command: string,
    extraEnvironment: NodeJS.ProcessEnv,
  ) {
    return execFileAsync('/bin/sh', [agentScript, command], {
      env: {
        ...process.env,
        COSIGN_BIN: fixture.cosign,
        AGENT_ENV_FILE: fixture.agentEnvironmentFile,
        DEPLOYMENT_STATE_DIR: fixture.stateDirectory,
        DEPLOY_SCRIPT: fixture.deployScript,
        DOCKER_BIN: fixture.docker,
        ENV_FILE: fixture.environmentFile,
        FAKE_DEPLOY_LOG: fixture.deployLog,
        FAKE_INTENT_FILE: fixture.intentFile,
        FAKE_TAGS_FILE: fixture.tagsFile,
        FAKE_TOOL_LOG: fixture.toolLog,
        ORAS_BIN: fixture.oras,
        ...extraEnvironment,
      },
    });
  }
});

function createIntent(
  runId: number,
  runAttempt: number,
  overrides: Partial<{ appImage: string; edgeImage: string }> = {},
) {
  return {
    schemaVersion: 1,
    runId,
    runAttempt,
    releaseTag: 'v0.2.0',
    commit: 'f'.repeat(40),
    appImage: overrides.appImage ?? appImage,
    edgeImage: overrides.edgeImage ?? edgeImage,
    createdAt: '2026-08-03T00:00:00Z',
  };
}

async function writeExecutable(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  await chmod(path, 0o755);
}
