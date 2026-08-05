import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url));
const deploymentScript = join(repositoryRoot, 'scripts/deploy-production.sh');

describe('production deployment script', () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
    );
  });

  it('fails the deployment while the production readiness endpoint is unavailable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'deploy-production-'));
    temporaryDirectories.push(root);
    const binDirectory = join(root, 'bin');
    const environmentFile = join(root, 'production.env');
    const curlLog = join(root, 'curl.log');

    await mkdir(binDirectory);
    await writeFile(
      environmentFile,
      [
        'APP_DOMAIN=wb.ifnet.top',
        'PRODUCTION_DEPLOYMENT_MODE=host-proxy',
        'APP_BIND_ADDRESS=127.0.0.1',
        'APP_PORT=18080',
        'CERTBOT_EMAIL=ci@example.com',
        'PREVIEW_TOKEN_SECRET=ci-only-secret-with-at-least-32-characters',
        'VISITOR_SUBJECT_SECRET=ci-only-stable-visitor-secret-at-least-32-characters',
        '',
      ].join('\n'),
    );
    await writeExecutable(
      join(binDirectory, 'docker'),
      `#!/bin/sh
set -eu
exit 0
`,
    );
    await writeExecutable(
      join(binDirectory, 'curl'),
      `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$FAKE_CURL_LOG"
case "$*" in
  */api/health/ready*) exit 22 ;;
  *) exit 0 ;;
esac
`,
    );
    await writeExecutable(
      join(binDirectory, 'sleep'),
      `#!/bin/sh
set -eu
exit 0
`,
    );

    await expect(
      execFileAsync('/bin/sh', [deploymentScript], {
        env: {
          ...process.env,
          APP_IMAGE_REF: `ghcr.io/example/app@sha256:${'a'.repeat(64)}`,
          DEPLOY_STRATEGY: 'pull',
          EDGE_IMAGE_REF: `ghcr.io/example/edge@sha256:${'b'.repeat(64)}`,
          ENV_FILE: environmentFile,
          FAKE_CURL_LOG: curlLog,
          PATH: `${binDirectory}:${process.env.PATH ?? ''}`,
          RELEASE_TAG: 'f'.repeat(40),
        },
      }),
    ).rejects.toMatchObject({ code: 1 });

    expect(await readFile(curlLog, 'utf8')).toContain('/api/health/ready');
  });
});

async function writeExecutable(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  await chmod(path, 0o755);
}
