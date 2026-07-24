import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { createFailClosedExternalServices } from '../src/runtime/external-services.js';
import { createReadinessCheck, type ReadinessRedis } from '../src/runtime/readiness.js';

const apps: Array<ReturnType<typeof buildApp>> = [];
const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

async function createDownloadsDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ifnet-readiness-'));
  temporaryPaths.push(directory);
  return directory;
}

function createApp(redis: ReadinessRedis, downloadsDirectory: string, now = 20_000) {
  const app = buildApp({
    checkReadiness: createReadinessCheck({
      downloadsDirectory,
      heartbeatKey: 'worker:heartbeat',
      heartbeatMaxAgeMs: 15_000,
      now: () => now,
      redis,
    }),
    externalServices: createFailClosedExternalServices(),
  });
  apps.push(app);
  return app;
}

describe('runtime readiness through the HTTP boundary', () => {
  it('reports a stale worker heartbeat as unavailable', async () => {
    const app = createApp(
      {
        get: async () => '1',
        ping: async () => 'PONG',
      },
      await createDownloadsDirectory(),
    );

    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      checks: {
        redis: { status: 'ok' },
        storage: { status: 'ok' },
        worker: { message: 'Worker heartbeat is stale', status: 'unavailable' },
      },
      status: 'not_ready',
    });
  });

  it('reports Redis failure without hiding healthy storage and heartbeat checks', async () => {
    const app = createApp(
      {
        get: async () => '19000',
        ping: async () => {
          throw new Error('connection refused');
        },
      },
      await createDownloadsDirectory(),
    );

    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      checks: {
        redis: { message: 'Redis is unavailable', status: 'unavailable' },
        storage: { status: 'ok' },
        worker: { status: 'ok' },
      },
      status: 'not_ready',
    });
  });

  it('reports a non-writable download target as unavailable', async () => {
    const directory = await createDownloadsDirectory();
    const filePath = join(directory, 'not-a-directory');
    await writeFile(filePath, 'occupied');
    const app = createApp(
      {
        get: async () => '19000',
        ping: async () => 'PONG',
      },
      filePath,
    );

    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      checks: {
        redis: { status: 'ok' },
        storage: { message: 'Download storage is unavailable', status: 'unavailable' },
        worker: { status: 'ok' },
      },
      status: 'not_ready',
    });
  });
});
