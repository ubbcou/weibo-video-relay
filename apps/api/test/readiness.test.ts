import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES } from '@ifnet/download-accounting';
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
      storagePressure: async () => ({
        checkedAt: now,
        directoryBytes: 0,
        hostUsedPercent: 10,
        level: 'normal',
      }),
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
        disk: { status: 'ok' },
        downloads: { status: 'ok' },
        redis: { status: 'ok' },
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
        disk: { status: 'ok' },
        downloads: { status: 'ok' },
        redis: { message: 'Redis is unavailable', status: 'unavailable' },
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
        disk: { status: 'ok' },
        downloads: { message: 'Download directory is unavailable', status: 'unavailable' },
        redis: { status: 'ok' },
        worker: { status: 'ok' },
      },
      status: 'not_ready',
    });
  });

  it('keeps liveness healthy while readiness rejects new work under disk pressure', async () => {
    const downloadsDirectory = await createDownloadsDirectory();
    const app = buildApp({
      checkReadiness: createReadinessCheck({
        downloadsDirectory,
        heartbeatKey: 'worker:heartbeat',
        heartbeatMaxAgeMs: 15_000,
        now: () => 20_000,
        redis: { get: async () => '19000', ping: async () => 'PONG' },
        storagePressure: async () => ({
          checkedAt: 20_000,
          directoryBytes: 0,
          hostUsedPercent: 80,
          level: 'rejecting',
        }),
      }),
      externalServices: createFailClosedExternalServices(),
    });
    apps.push(app);

    const [live, ready] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/health/live' }),
      app.inject({ method: 'GET', url: '/api/health/ready' }),
    ]);

    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({
      checks: {
        disk: { message: 'Disk admission is degraded', status: 'unavailable' },
        downloads: { status: 'ok' },
      },
      status: 'not_ready',
    });
  });

  it('reports storage unavailable when queued reservations consume the soft limit', async () => {
    const downloadsDirectory = await createDownloadsDirectory();
    const app = buildApp({
      checkReadiness: createReadinessCheck({
        downloadsDirectory,
        getStorageCapacity: async () => ({
          full: true,
          remainingBytes: 0,
          usedBytes: DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES,
        }),
        heartbeatKey: 'worker:heartbeat',
        heartbeatMaxAgeMs: 15_000,
        now: () => 20_000,
        redis: { get: async () => '19000', ping: async () => 'PONG' },
        storagePressure: async () => ({
          checkedAt: 20_000,
          directoryBytes: 0,
          hostUsedPercent: 10,
          level: 'normal',
        }),
      }),
      externalServices: createFailClosedExternalServices(),
    });
    apps.push(app);

    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      checks: {
        disk: { message: 'Disk admission is degraded', status: 'unavailable' },
        downloads: { status: 'ok' },
      },
      status: 'not_ready',
    });
  });
});
