import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';

import {
  DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES,
  createRedisDownloadAccountingStore,
} from '@ifnet/download-accounting';
import type { StoragePressureSnapshot } from '@ifnet/download-accounting/storage-pressure';

import { createSuccessfulExternalServices } from './support/external-services.js';
import { createHttpHarness, type HttpHarness } from './support/http-harness.js';
import {
  createdTaskFromResponse,
  waitForStatus,
  type CreatedTask,
} from './support/download-tasks.js';
import { createSuccessfulVideoInspection } from './support/video-inspection.js';

const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
const harnesses: HttpHarness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

describe('disk pressure degradation', () => {
  it('rejects creation at 80%, keeps preview and existing downloads available, then recovers', async () => {
    let pressure = snapshot('rejecting', 80, 0);
    const harness = await createPressureHarness(() => pressure);
    harnesses.push(harness);
    const clientIp = '203.0.113.90';
    const previewToken = await createPreviewToken(harness, clientIp);

    const rejected = await createTask(harness, previewToken, clientIp);
    expect(rejected.statusCode).toBe(503);
    expect(rejected.json()).toMatchObject({
      error: { code: 'DOWNLOAD_DISK_PRESSURE', retryAfterSeconds: 30 },
      quota: { availability: 'disk_pressure', dailyRemaining: 5 },
    });
    const quota = await harness.app.inject({
      method: 'GET',
      remoteAddress: clientIp,
      url: '/api/tasks/quota',
    });
    expect(quota.statusCode).toBe(200);
    expect(quota.json()).toMatchObject({ availability: 'disk_pressure' });
    expect((await harness.app.inject({ method: 'GET', url: '/api/health/live' })).statusCode).toBe(
      200,
    );
    expect((await harness.app.inject({ method: 'GET', url: '/api/health/ready' })).statusCode).toBe(
      503,
    );

    pressure = snapshot('normal', 79, 0);
    const recovered = await createTask(harness, previewToken, clientIp);
    expect(recovered.statusCode).toBe(201);
    await waitForStatus(harness, createdTaskFromResponse(recovered), clientIp, 'completed');
  });

  it('uses one atomic capacity view across concurrent API instances', async () => {
    const directoryBytes = DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES - 150 * 1024 ** 2;
    const pressure = snapshot('normal', 40, directoryBytes);
    const externalServices = createSuccessfulExternalServices({
      inspectVideo: vi.fn(async ({ url }) => ({
        ...createSuccessfulVideoInspection(),
        videoId: url.pathname.split(':').at(-1) ?? url.href,
      })),
    });
    const harness = await createHttpHarness({
      externalServices,
      storagePressure: async () => pressure,
      workerEnvironment: {
        FAKE_DOWNLOAD_HANG: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const secondApi = await harness.createApi(externalServices);
    const firstPreview = await createPreviewToken(
      harness,
      '203.0.113.91',
      'https://weibo.com/tv/show/1034:pressure-one',
    );
    const secondPreview = await createPreviewToken(
      harness,
      '203.0.113.92',
      'https://weibo.com/tv/show/1034:pressure-two',
    );

    const responses = await Promise.all([
      createTask(harness, firstPreview, '203.0.113.91'),
      secondApi.inject({
        method: 'POST',
        payload: { previewToken: secondPreview },
        remoteAddress: '203.0.113.92',
        url: '/api/tasks',
      }),
    ]);

    expect(responses.filter((response) => response.statusCode === 201)).toHaveLength(1);
    const rejected = responses.find((response) => response.statusCode === 503);
    expect(rejected?.json()).toMatchObject({
      error: { code: 'DOWNLOAD_STORAGE_FULL' },
      quota: {
        availability: 'storage_full',
        dailyRemaining: 5,
        minuteRemaining: 5,
        storageBytesRemaining: 30 * 1024 ** 2,
      },
    });
  });

  it('cleans expired files immediately at 90% but retains non-expired files if cleanup is insufficient', async () => {
    let now = Date.now();
    let pressure = snapshot('normal', 40, 0);
    const harness = await createHttpHarness({
      cleanupIntervalMs: 60_000,
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      pressureCheckIntervalMs: 25,
      storagePressure: async () => pressure,
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const clientIp = '203.0.113.94';
    const previewToken = await createPreviewToken(harness, clientIp);
    const taskResponse = await createTask(harness, previewToken, clientIp);
    const task = createdTaskFromResponse(taskResponse);
    const completed = await waitForStatus(harness, task, clientIp, 'completed');
    const taskDirectory = join(harness.downloadsDirectory, task.taskId);
    await expect(access(taskDirectory)).resolves.toBeUndefined();

    pressure = snapshot('paused', 90, 20);
    await new Promise((resolve) => setTimeout(resolve, 75));
    await expect(access(taskDirectory)).resolves.toBeUndefined();
    const blockedPreview = await createPreviewToken(harness, '203.0.113.95');
    expect((await createTask(harness, blockedPreview, '203.0.113.95')).statusCode).toBe(503);

    now = Date.parse(completed.json().expiresAt as string);
    await expectPathToDisappear(taskDirectory);
    pressure = snapshot('normal', 70, 0);
    const recoveredPreview = await createPreviewToken(harness, '203.0.113.95');
    const recovered = await createTask(harness, recoveredPreview, '203.0.113.95');
    expect(recovered.statusCode).toBe(201);
  });

  it('drops an untracked measured baseline after its reservation is released', async () => {
    const harness = await createPressureHarness(() => snapshot('normal', 40, 0));
    harnesses.push(harness);
    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: null });
    const accounting = createRedisDownloadAccountingStore(redis, 'orphan-capacity-test');
    const taskId = '250dd3e5-2587-42d7-8df8-181d7115a121';

    try {
      await expect(
        accounting.reserveStorage({
          measuredDirectoryBytes: DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES - 150 * 1024 ** 2,
          reservationBytes: 120 * 1024 ** 2,
          taskId,
        }),
      ).resolves.toBe(true);

      await accounting.releaseStorage(taskId);

      await expect(accounting.getStorageCapacity(0)).resolves.toEqual({
        full: false,
        remainingBytes: DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES,
        usedBytes: 0,
      });
    } finally {
      redis.disconnect();
    }
  });
});

function createPressureHarness(storagePressure: () => StoragePressureSnapshot) {
  return createHttpHarness({
    externalServices: createSuccessfulExternalServices(),
    pressureCheckIntervalMs: 25,
    storagePressure: async () => storagePressure(),
    workerEnvironment: {
      FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
      YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
    },
  });
}

function snapshot(
  level: StoragePressureSnapshot['level'],
  hostUsedPercent: number,
  directoryBytes: number,
): StoragePressureSnapshot {
  return { checkedAt: Date.now(), directoryBytes, hostUsedPercent, level };
}

async function createPreviewToken(
  harness: HttpHarness,
  remoteAddress: string,
  url = 'https://weibo.com/tv/show/1034:5054085358092320',
): Promise<string> {
  const response = await harness.app.inject({
    method: 'POST',
    payload: { url },
    remoteAddress,
    url: '/api/previews',
  });
  expect(response.statusCode).toBe(200);
  return response.json().previewToken as string;
}

function createTask(harness: HttpHarness, previewToken: string, remoteAddress: string) {
  return harness.app.inject({
    method: 'POST',
    payload: { previewToken },
    remoteAddress,
    url: '/api/tasks',
  });
}

async function expectPathToDisappear(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await access(path);
      await new Promise((resolve) => setTimeout(resolve, 25));
    } catch {
      return;
    }
  }
  throw new Error(`Timed out waiting for ${path} to be removed`);
}
