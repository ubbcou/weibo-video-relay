import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Job } from 'bullmq';
import { Redis } from 'ioredis';

import { DOWNLOAD_QUEUE_NAME } from '@ifnet/contracts';
import type { StoragePressureSnapshot } from '@ifnet/download-accounting/storage-pressure';

import { createSuccessfulExternalServices } from '../../api/test/support/external-services.js';
import { createHttpHarness, type HttpHarness } from '../../api/test/support/http-harness.js';
import {
  createdTaskFromResponse,
  getTask,
  waitForStatus,
} from '../../api/test/support/download-tasks.js';
import { createDownloadWorker } from '../src/download-worker.js';

const fixtureDirectory = fileURLToPath(new URL('../../api/test/fixtures/', import.meta.url));
const harnesses: HttpHarness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

describe('worker disk pressure degradation', () => {
  it('pauses before taking queued work at 90% and resumes automatically', async () => {
    let pressure = snapshot('normal', 40);
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
      pressureCheckIntervalMs: 25,
      storagePressure: async () => pressure,
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    await harness.crashWorker();
    const clientIp = '203.0.113.93';
    const previewToken = await createPreviewToken(harness, clientIp);
    const taskResponse = await harness.app.inject({
      method: 'POST',
      payload: { previewToken },
      remoteAddress: clientIp,
      url: '/api/tasks',
    });
    expect(taskResponse.statusCode).toBe(201);
    const task = createdTaskFromResponse(taskResponse);

    pressure = snapshot('paused', 90);
    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: null });
    const worker = await createDownloadWorker({
      downloadsDirectory: harness.downloadsDirectory,
      ffmpegPath: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
      pressureCheckIntervalMs: 25,
      queueName: DOWNLOAD_QUEUE_NAME,
      redis,
      storagePressure: async () => pressure,
      ytDlpPath: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await getTask(harness, task, clientIp)).json()).toMatchObject({ status: 'queued' });

      pressure = snapshot('normal', 79);
      await waitForStatus(harness, task, clientIp, 'completed');
    } finally {
      await worker.close();
      redis.disconnect();
    }
  });

  it('rechecks pressure at the job boundary without consuming an attempt', async () => {
    let pressure = snapshot('paused', 90);
    let inspections = 0;
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
      pressureCheckIntervalMs: 25,
      storagePressure: async () => snapshot('normal', 40),
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    await harness.crashWorker();
    const clientIp = '203.0.113.96';
    const previewToken = await createPreviewToken(harness, clientIp);
    const taskResponse = await harness.app.inject({
      method: 'POST',
      payload: { previewToken },
      remoteAddress: clientIp,
      url: '/api/tasks',
    });
    expect(taskResponse.statusCode).toBe(201);
    const task = createdTaskFromResponse(taskResponse);

    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: null });
    const worker = await createDownloadWorker({
      downloadsDirectory: harness.downloadsDirectory,
      ffmpegPath: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
      pressureCheckIntervalMs: 25,
      queueName: DOWNLOAD_QUEUE_NAME,
      redis,
      storagePressure: async () => {
        inspections += 1;
        return inspections === 1 ? snapshot('normal', 40) : pressure;
      },
      ytDlpPath: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await getTask(harness, task, clientIp)).json()).toMatchObject({
        attempt: 1,
        status: 'queued',
      });

      pressure = snapshot('normal', 79);
      const completed = await waitForStatus(harness, task, clientIp, 'completed');
      expect(completed.json()).toMatchObject({ attempt: 2, status: 'completed' });
    } finally {
      await worker.close();
      redis.disconnect();
    }
  });

  it('resumes when pressure recovers while a boundary pause is still being applied', async () => {
    let pressure = snapshot('paused', 90);
    let inspections = 0;
    let releaseMoveToWait!: () => void;
    let reachedMoveToWait!: () => void;
    const moveToWaitGate = new Promise<void>((resolve) => {
      releaseMoveToWait = resolve;
    });
    const moveToWaitReached = new Promise<void>((resolve) => {
      reachedMoveToWait = resolve;
    });
    const originalMoveToWait = Job.prototype.moveToWait;
    const moveToWait = vi
      .spyOn(Job.prototype, 'moveToWait')
      .mockImplementation(async function (token) {
        const result = await originalMoveToWait.call(this, token);
        pressure = snapshot('normal', 79);
        reachedMoveToWait();
        await moveToWaitGate;
        return result;
      });
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
      storagePressure: async () => snapshot('normal', 40),
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    await harness.crashWorker();
    const clientIp = '203.0.113.97';
    const previewToken = await createPreviewToken(harness, clientIp);
    const taskResponse = await harness.app.inject({
      method: 'POST',
      payload: { previewToken },
      remoteAddress: clientIp,
      url: '/api/tasks',
    });
    expect(taskResponse.statusCode).toBe(201);
    const task = createdTaskFromResponse(taskResponse);

    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: null });
    let worker: Awaited<ReturnType<typeof createDownloadWorker>> | undefined;
    try {
      worker = await createDownloadWorker({
        downloadsDirectory: harness.downloadsDirectory,
        ffmpegPath: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        pressureCheckIntervalMs: 500,
        queueName: DOWNLOAD_QUEUE_NAME,
        redis,
        storagePressure: async () => {
          inspections += 1;
          return inspections === 1 ? snapshot('normal', 40) : pressure;
        },
        ytDlpPath: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      });
      await moveToWaitReached;
      await new Promise((resolve) => setTimeout(resolve, 600));
      releaseMoveToWait();

      await waitForStatus(harness, task, clientIp, 'completed');
    } finally {
      releaseMoveToWait();
      moveToWait.mockRestore();
      await worker?.close();
      redis.disconnect();
    }
  });
});

function snapshot(
  level: StoragePressureSnapshot['level'],
  hostUsedPercent: number,
): StoragePressureSnapshot {
  return { checkedAt: Date.now(), directoryBytes: 0, hostUsedPercent, level };
}

async function createPreviewToken(harness: HttpHarness, remoteAddress: string): Promise<string> {
  const response = await harness.app.inject({
    method: 'POST',
    payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
    remoteAddress,
    url: '/api/previews',
  });
  expect(response.statusCode).toBe(200);
  return response.json().previewToken as string;
}
