#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = resolve(process.argv[2] ?? process.cwd());
const scanner = process.env.GITLEAKS_BIN;
const config = resolve(repositoryRoot, '.gitleaks.toml');
const image =
  'ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f';
const configuredTimeout = Number(process.env.SECRET_SCAN_TIMEOUT_MS ?? 300_000);
const timeout =
  Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 300_000;

runScan('dir', 'working tree');
runScan('git', 'Git history');

console.log('No secrets found in working tree or reachable Git history.');

function runScan(mode, label) {
  const invocation = createInvocation(mode, source);
  const result = spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    timeout,
  });

  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');

  if (result.error?.code === 'ETIMEDOUT') {
    console.error(`Secret scan timed out after ${timeout}ms.`);
    process.exit(124);
  }

  if (result.status !== 0) {
    console.error(`Secret scan failed in ${label}.`);
    process.exit(result.status ?? 2);
  }
}

function createInvocation(mode, localSource) {
  const modeArguments = mode === 'git' ? ['--log-opts=--all'] : [];

  if (scanner) {
    return {
      command: scanner,
      args: [
        mode,
        '--no-banner',
        '--redact=100',
        `--config=${config}`,
        ...modeArguments,
        localSource,
      ],
    };
  }

  const user =
    typeof process.getuid === 'function' && typeof process.getgid === 'function'
      ? `${process.getuid()}:${process.getgid()}`
      : '1000:1000';

  return {
    command: 'docker',
    args: [
      'run',
      '--rm',
      '--user',
      user,
      '--env',
      'GIT_CONFIG_COUNT=1',
      '--env',
      'GIT_CONFIG_KEY_0=safe.directory',
      '--env',
      'GIT_CONFIG_VALUE_0=/repo',
      '--volume',
      `${localSource}:/repo:ro`,
      '--volume',
      `${config}:/gitleaks-config.toml:ro`,
      '--workdir',
      '/repo',
      image,
      mode,
      '--no-banner',
      '--redact=100',
      '--config=/gitleaks-config.toml',
      ...modeArguments,
      '/repo',
    ],
  };
}
