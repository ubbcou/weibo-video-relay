import { chmod, mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { afterEach, describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../..');
const temporaryDirectories: string[] = [];

describe('secret scanning entry point', () => {
  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it('rejects a high-confidence secret in the working tree without echoing it', async () => {
    const repository = await createTemporaryRepository();
    const token = ['ghp', '_', 'A'.repeat(36)].join('');
    await writeFile(join(repository, 'local.env'), `GITHUB_TOKEN=${token}\n`);

    const scanner = await createScannerFixture();
    const result = spawnSync(
      process.execPath,
      [join(repositoryRoot, 'scripts/scan-secrets.mjs'), repository],
      {
        cwd: repositoryRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          GITLEAKS_BIN: scanner,
        },
      },
    );

    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('Finding: REDACTED');
    expect(`${result.stdout}${result.stderr}`).toContain('Secret scan failed in working tree.');
    expect(`${result.stdout}${result.stderr}`).not.toContain(token);
  });

  it('rejects a secret that was deleted from the working tree but remains in reachable history', async () => {
    const repository = await createTemporaryRepository();
    runGit(repository, ['init']);
    runGit(repository, ['config', 'user.email', 'secret-scan@example.invalid']);
    runGit(repository, ['config', 'user.name', 'Secret Scan Test']);

    const token = ['ghp', '_', 'B'.repeat(36)].join('');
    await writeFile(join(repository, 'local.env'), `GITHUB_TOKEN=${token}\n`);
    runGit(repository, ['add', 'local.env']);
    runGit(repository, ['commit', '-m', 'add temporary credential']);
    await unlink(join(repository, 'local.env'));
    runGit(repository, ['add', 'local.env']);
    runGit(repository, ['commit', '-m', 'remove temporary credential']);

    const scanner = await createScannerFixture();
    const result = runSecretScan(repository, scanner);

    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('Secret scan failed in Git history.');
    expect(`${result.stdout}${result.stderr}`).not.toContain(token);
  });

  it('accepts explicit placeholders and ordinary test data', async () => {
    const repository = await createTemporaryRepository();
    runGit(repository, ['init']);
    runGit(repository, ['config', 'user.email', 'secret-scan@example.invalid']);
    runGit(repository, ['config', 'user.name', 'Secret Scan Test']);
    await writeFile(
      join(repository, '.env.example'),
      ['GITHUB_TOKEN=replace-me', 'REDIS_URL=redis://redis:6379', 'TEST_AUTH_TOKEN=test-only'].join(
        '\n',
      ),
    );
    runGit(repository, ['add', '.env.example']);
    runGit(repository, ['commit', '-m', 'add safe examples']);

    const scanner = await createScannerFixture();
    const result = runSecretScan(repository, scanner);

    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('No secrets found in working tree or reachable Git history.');
  });

  it('stops a scanner that exceeds the configured timeout', async () => {
    const repository = await createTemporaryRepository();
    const scanner = await createScannerFixture();
    const startedAt = Date.now();

    const result = runSecretScan(repository, scanner, {
      GITLEAKS_FIXTURE_DELAY_MS: '500',
      SECRET_SCAN_TIMEOUT_MS: '50',
    });

    expect(result.status).toBe(124);
    expect(`${result.stdout}${result.stderr}`).toContain('Secret scan timed out after 50ms.');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it('uses the repository-pinned Gitleaks container when no global binary is configured', async () => {
    const repository = await createTemporaryRepository();
    const directory = await mkdtemp(join(tmpdir(), 'ifnet-secret-scan-docker-'));
    temporaryDirectories.push(directory);
    const docker = join(directory, 'docker');
    const invocationsFile = join(directory, 'invocations.jsonl');
    await writeFile(
      docker,
      `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.GITLEAKS_INVOCATIONS, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
    );
    await chmod(docker, 0o755);

    const result = spawnSync(
      process.execPath,
      [join(repositoryRoot, 'scripts/scan-secrets.mjs'), repository],
      {
        cwd: repositoryRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          GITLEAKS_BIN: '',
          GITLEAKS_INVOCATIONS: invocationsFile,
          PATH: `${directory}:${process.env.PATH}`,
        },
      },
    );

    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const invocations = (await readFile(invocationsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    expect(invocations).toHaveLength(2);
    const workingTreeInvocation = invocations[0];
    const historyInvocation = invocations[1];
    if (!workingTreeInvocation || !historyInvocation) {
      throw new Error('Expected one working-tree scan and one Git-history scan.');
    }
    expect(
      invocations.every((args) =>
        args.includes(
          'ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f',
        ),
      ),
    ).toBe(true);
    expect(invocations.flat()).not.toContain('latest');
    expect(historyInvocation.join(' ')).toContain(
      '--env GIT_CONFIG_COUNT=1 --env GIT_CONFIG_KEY_0=safe.directory --env GIT_CONFIG_VALUE_0=/repo',
    );
    expect(workingTreeInvocation).toContain('dir');
    expect(historyInvocation).toContain('git');
    expect(historyInvocation).toContain('--log-opts=--all');
  });
});

async function createTemporaryRepository(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ifnet-secret-scan-repository-'));
  temporaryDirectories.push(directory);
  await mkdir(join(directory, '.git'));
  return directory;
}

async function createScannerFixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ifnet-secret-scan-fixture-'));
  temporaryDirectories.push(directory);
  const scanner = join(directory, 'gitleaks');

  await writeFile(
    scanner,
    `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const delay = Number(process.env.GITLEAKS_FIXTURE_DELAY_MS ?? 0);
if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
const mode = args[0];
const source = args.at(-1);
const token = ['ghp', '_', 'A'.repeat(36)].join('');
const { existsSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const current = existsSync(join(source, 'local.env'))
  ? readFileSync(join(source, 'local.env'), 'utf8')
  : '';
const content = mode === 'git'
  ? execFileSync('git', ['-C', source, 'log', '-p', '--all'], { encoding: 'utf8' })
  : current;
const match = content.match(/ghp_[A-Za-z0-9]{36}/)?.[0];
if (match) {
  const finding = args.includes('--redact=100') ? 'REDACTED' : match;
  process.stderr.write('Finding: ' + finding + '\\n');
  process.exit(1);
}
`,
  );
  await chmod(scanner, 0o755);
  return scanner;
}

function runSecretScan(repository: string, scanner: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    process.execPath,
    [join(repositoryRoot, 'scripts/scan-secrets.mjs'), repository],
    {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITLEAKS_BIN: scanner,
        ...env,
      },
    },
  );
}

function runGit(repository: string, args: string[]): void {
  const result = spawnSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}
