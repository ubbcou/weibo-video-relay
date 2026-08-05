import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DOWNLOAD_CANCEL_KEY_PREFIX,
  DOWNLOAD_EXPIRED_KEY_PREFIX,
  DOWNLOAD_QUEUE_NAME,
  DOWNLOAD_REUSED_TASK_KEY_PREFIX,
  type DownloadJobData,
  type DownloadJobResult,
} from '@ifnet/contracts';

import { createVisitorIdentity } from '../src/identity/identity-module.js';
import { createSuccessfulExternalServices } from './support/external-services.js';
import {
  createdTaskFromResponse,
  getTask,
  waitForStatus,
  type CreatedTask,
} from './support/download-tasks.js';
import { createHttpHarness, type HttpHarness } from './support/http-harness.js';

const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
const harnesses: HttpHarness[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe('download file reuse and lifecycle', () => {
  it('lets an in-progress follower finish after the source owner cancels its own task', async () => {
    const processDirectory = await mkdtemp(join(tmpdir(), 'ifnet-cancel-reuse-'));
    temporaryDirectories.push(processDirectory);
    const processLog = join(processDirectory, 'process.log');
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
      workerEnvironment: {
        FAKE_DOWNLOAD_DELAY_MS: '300',
        FAKE_MERGE_DELAY_MS: '300',
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const previewToken = await createPreviewToken(harness, '203.0.113.70');
    const source = await createTask(harness, previewToken, '203.0.113.70');
    await waitForStatus(harness, source, '203.0.113.70', 'downloading');
    const follower = await createTask(harness, previewToken, '203.0.113.71');

    const cancellation = await harness.app.inject({
      headers: { authorization: `Bearer ${source.taskToken}` },
      method: 'DELETE',
      remoteAddress: '203.0.113.70',
      url: `/api/tasks/${source.taskId}`,
    });
    expect(cancellation.statusCode).toBe(200);
    expect(cancellation.json()).toMatchObject({ status: 'cancelled', taskId: source.taskId });
    expect((await getTask(harness, source, '203.0.113.70')).json()).toMatchObject({
      status: 'cancelled',
    });

    await waitForStatus(harness, follower, '203.0.113.71', 'completed');
    const sourceDownload = await harness.app.inject({
      headers: { authorization: `Bearer ${source.taskToken}` },
      method: 'GET',
      remoteAddress: '203.0.113.70',
      url: `/api/tasks/${source.taskId}/download`,
    });
    expect(sourceDownload.statusCode).toBe(401);
    const followerDownload = await harness.app.inject({
      headers: { authorization: `Bearer ${follower.taskToken}` },
      method: 'GET',
      remoteAddress: '203.0.113.71',
      url: `/api/tasks/${follower.taskId}/download`,
    });
    expect(followerDownload.statusCode).toBe(200);
    expect(followerDownload.headers['x-accel-redirect']).toBe(
      `/protected-downloads/${source.taskId}/video.mp4`,
    );

    const processEvents = await readFile(processLog, 'utf8');
    expect(processEvents.match(/download:start/g)).toHaveLength(1);
    expect(processEvents.match(/merge:start/g)).toHaveLength(1);
  });

  it('coalesces in-progress and completed reuse while keeping task authorization independent', async () => {
    let now = Date.now();
    const processDirectory = await mkdtemp(join(tmpdir(), 'ifnet-file-reuse-'));
    temporaryDirectories.push(processDirectory);
    const processLog = join(processDirectory, 'process.log');
    const harness = await createHttpHarness({
      cleanupIntervalMs: 25,
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      workerEnvironment: {
        FAKE_DOWNLOAD_DELAY_MS: '300',
        FAKE_MERGE_DELAY_MS: '300',
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const previewToken = await createPreviewToken(harness, '203.0.113.80');
    const producer = await createTask(harness, previewToken, '203.0.113.80');
    await waitForStatus(harness, producer, '203.0.113.80', 'downloading');

    const inProgressReuse = await createTask(harness, previewToken, '203.0.113.81');
    const redis = new Redis(harness.redisUrl);
    const reusedRecord = await redis.get(
      `${DOWNLOAD_REUSED_TASK_KEY_PREFIX}${inProgressReuse.taskId}`,
    );
    redis.disconnect();
    expect(JSON.parse(reusedRecord ?? '{}')).toMatchObject({
      authorizationHash: expect.any(String),
      authorizationVersion: 2,
      ownerSubject: visitorOwner('203.0.113.81'),
      taskId: inProgressReuse.taskId,
    });
    const following = await getTask(harness, inProgressReuse, '203.0.113.81');
    expect(following.statusCode).toBe(200);
    expect(following.json()).toMatchObject({
      status: 'downloading',
      taskId: inProgressReuse.taskId,
    });

    const producerCompleted = await waitForStatus(harness, producer, '203.0.113.80', 'completed');
    const reusedCompleted = await waitForStatus(
      harness,
      inProgressReuse,
      '203.0.113.81',
      'completed',
    );
    const completedReuse = await createTask(harness, previewToken, '203.0.113.82');
    const cachedCompleted = await waitForStatus(
      harness,
      completedReuse,
      '203.0.113.82',
      'completed',
    );

    const processEvents = await readFile(processLog, 'utf8');
    expect(processEvents.match(/download:start/g)).toHaveLength(1);
    expect(processEvents.match(/merge:start/g)).toHaveLength(1);
    expect(new Set([producer.taskId, inProgressReuse.taskId, completedReuse.taskId]).size).toBe(3);
    expect(
      new Set([producer.taskToken, inProgressReuse.taskToken, completedReuse.taskToken]).size,
    ).toBe(3);
    expect(reusedCompleted.json().expiresAt).toBe(producerCompleted.json().expiresAt);
    expect(cachedCompleted.json().expiresAt).toBe(producerCompleted.json().expiresAt);

    const wrongToken = await harness.app.inject({
      headers: { authorization: `Bearer ${producer.taskToken}` },
      method: 'GET',
      remoteAddress: '203.0.113.81',
      url: `/api/tasks/${inProgressReuse.taskId}/download`,
    });
    expect(wrongToken.statusCode).toBe(401);

    for (const [task, remoteAddress] of [
      [producer, '203.0.113.80'],
      [inProgressReuse, '203.0.113.81'],
      [completedReuse, '203.0.113.82'],
    ] as const) {
      const download = await harness.app.inject({
        headers: { authorization: `Bearer ${task.taskToken}` },
        method: 'GET',
        remoteAddress,
        url: `/api/tasks/${task.taskId}/download`,
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers['x-accel-redirect']).toBe(
        `/protected-downloads/${producer.taskId}/video.mp4`,
      );
      const quota = await harness.app.inject({
        method: 'GET',
        remoteAddress,
        url: '/api/tasks/quota',
      });
      expect(quota.json()).toMatchObject({ dailyRemaining: 4 });
    }

    const expiresAt = Date.parse(producerCompleted.json().expiresAt as string);
    now = expiresAt - 1;
    expect((await getTask(harness, producer, '203.0.113.80')).json()).toMatchObject({
      expiresInSeconds: 1,
      status: 'completed',
    });

    now = expiresAt;
    for (const [task, remoteAddress] of [
      [producer, '203.0.113.80'],
      [inProgressReuse, '203.0.113.81'],
      [completedReuse, '203.0.113.82'],
    ] as const) {
      expect((await getTask(harness, task, remoteAddress)).json()).toMatchObject({
        expiresAt: new Date(expiresAt).toISOString(),
        expiresInSeconds: 0,
        status: 'expired',
      });
      const ranged = await harness.app.inject({
        headers: {
          authorization: `Bearer ${task.taskToken}`,
          range: 'bytes=0-3',
        },
        method: 'GET',
        remoteAddress,
        url: `/api/tasks/${task.taskId}/download`,
      });
      expect(ranged.statusCode).toBe(401);
    }

    await expectPathToDisappear(join(harness.downloadsDirectory, producer.taskId));
    const expiredRedis = new Redis(harness.redisUrl);
    for (const [task, remoteAddress] of [
      [inProgressReuse, '203.0.113.81'],
      [completedReuse, '203.0.113.82'],
    ] as const) {
      expect(await expiredRedis.get(`${DOWNLOAD_REUSED_TASK_KEY_PREFIX}${task.taskId}`)).toBeNull();
      const expiredRecord = await expiredRedis.get(`${DOWNLOAD_EXPIRED_KEY_PREFIX}${task.taskId}`);
      expect(JSON.parse(expiredRecord ?? '{}')).toMatchObject({
        authorizationHash: expect.any(String),
        authorizationVersion: 2,
        expiresAt,
        ownerSubject: visitorOwner(remoteAddress),
      });
    }
    expiredRedis.disconnect();
  });

  it('removes sensitive completed jobs at artifact expiry while preserving authorized expired status', async () => {
    let now = Date.now();
    const clientIp = '203.0.113.85';
    const sourceUrl = 'https://weibo.com/tv/show/1034:file-lifecycle';
    const mediaUrl = 'https://f.video.weibocdn.com/video.mp4';
    const harness = await createHttpHarness({
      cleanupIntervalMs: 25,
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(DOWNLOAD_QUEUE_NAME, {
      connection: { url: harness.redisUrl },
    });
    const redis = new Redis(harness.redisUrl);

    try {
      const previewToken = await createPreviewToken(harness, clientIp);
      const task = await createTask(harness, previewToken, clientIp);
      const completed = await waitForStatus(harness, task, clientIp, 'completed');
      const completedJob = await queue.getJob(task.taskId);
      expect(completedJob?.data).toMatchObject({
        authorizationVersion: 2,
        ownerSubject: visitorOwner(clientIp),
        preview: { mediaUrl, sourceUrl },
      });
      expect(completedJob?.data).not.toHaveProperty('clientIp');

      now = Date.parse(completed.json().expiresAt as string);
      await expectPathToDisappear(join(harness.downloadsDirectory, task.taskId));
      await expectJobToDisappear(queue, task.taskId);
      const expiredRecord = await redis.get(`${DOWNLOAD_EXPIRED_KEY_PREFIX}${task.taskId}`);
      expect(expiredRecord).not.toContain(sourceUrl);
      expect(expiredRecord).not.toContain(mediaUrl);
      expect(JSON.parse(expiredRecord ?? '{}')).toMatchObject({
        authorizationHash: expect.any(String),
        authorizationVersion: 2,
        expiresAt: Date.parse(completed.json().expiresAt as string),
        ownerSubject: visitorOwner(clientIp),
      });

      const expired = await getTask(harness, task, clientIp);
      expect(expired.statusCode).toBe(200);
      expect(expired.json()).toMatchObject({
        expiresAt: completed.json().expiresAt,
        expiresInSeconds: 0,
        status: 'expired',
      });
      expect((await getTask(harness, task, '203.0.113.86')).statusCode).toBe(401);
      expect(
        (
          await getTask(
            harness,
            { ...task, cookie: undefined, taskToken: 'invalid-task-token' },
            clientIp,
          )
        ).statusCode,
      ).toBe(401);
    } finally {
      redis.disconnect();
      await queue.close();
    }
  });

  it('removes sensitive failed jobs after the two-day terminal retention period', async () => {
    let now = Date.now();
    const clientIp = '203.0.113.87';
    const harness = await createHttpHarness({
      cleanupIntervalMs: 25,
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: '/missing-yt-dlp',
      },
    });
    harnesses.push(harness);
    const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(DOWNLOAD_QUEUE_NAME, {
      connection: { url: harness.redisUrl },
    });

    try {
      const previewToken = await createPreviewToken(harness, clientIp);
      const task = await createTask(harness, previewToken, clientIp);
      const failed = await waitForStatus(harness, task, clientIp, 'failed');
      expect(failed.statusCode).toBe(200);
      const failedJob = await queue.getJob(task.taskId);
      expect(failedJob?.data).toMatchObject({
        authorizationVersion: 2,
        ownerSubject: visitorOwner(clientIp),
        preview: {
          mediaUrl: 'https://f.video.weibocdn.com/video.mp4',
          sourceUrl: 'https://weibo.com/tv/show/1034:file-lifecycle',
        },
      });
      expect(failedJob?.data).not.toHaveProperty('clientIp');

      now = (failedJob?.finishedOn ?? now) + 2 * 24 * 60 * 60 * 1_000 + 1;
      await expectJobToDisappear(queue, task.taskId);
      expect((await getTask(harness, task, clientIp)).statusCode).toBe(401);
    } finally {
      await queue.close();
    }
  });

  it('removes sensitive cancelled jobs after the two-day terminal retention period', async () => {
    let now = Date.now();
    const clientIp = '203.0.113.88';
    const harness = await createHttpHarness({
      cleanupIntervalMs: 25,
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      workerEnvironment: {
        FAKE_DOWNLOAD_HANG: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(DOWNLOAD_QUEUE_NAME, {
      connection: { url: harness.redisUrl },
    });
    const redis = new Redis(harness.redisUrl);

    try {
      const previewToken = await createPreviewToken(harness, clientIp);
      const task = await createTask(harness, previewToken, clientIp);
      await waitForStatus(harness, task, clientIp, 'downloading');
      const cancellation = await harness.app.inject({
        headers: { authorization: `Bearer ${task.taskToken}` },
        method: 'DELETE',
        remoteAddress: clientIp,
        url: `/api/tasks/${task.taskId}`,
      });
      expect(cancellation.statusCode).toBe(200);
      expect(cancellation.json()).toMatchObject({ status: 'cancelled' });
      const cancellationRecord = await redis.get(`${DOWNLOAD_CANCEL_KEY_PREFIX}${task.taskId}`);
      expect(cancellationRecord).not.toContain('https://weibo.com/');
      expect(cancellationRecord).not.toContain('https://f.video.weibocdn.com/');
      expect(JSON.parse(cancellationRecord ?? '{}')).toMatchObject({
        attemptsMade: expect.any(Number),
        authorizationHash: expect.any(String),
        authorizationVersion: 2,
        ownerSubject: visitorOwner(clientIp),
        taskId: task.taskId,
      });

      const cancelledJob = await waitForFailedJob(queue, task.taskId);
      expect(cancelledJob.failedReason).toBe('TASK_CANCELLED');
      expect(cancelledJob.data).toMatchObject({
        authorizationVersion: 2,
        ownerSubject: visitorOwner(clientIp),
        preview: {
          mediaUrl: 'https://f.video.weibocdn.com/video.mp4',
          sourceUrl: 'https://weibo.com/tv/show/1034:file-lifecycle',
        },
      });
      expect(cancelledJob.data).not.toHaveProperty('clientIp');

      now = (cancelledJob.finishedOn ?? now) + 2 * 24 * 60 * 60 * 1_000 + 1;
      await expectJobToDisappear(queue, task.taskId);
    } finally {
      redis.disconnect();
      await queue.close();
    }
  });

  it('removes startup orphans and expires completed tasks whose file is missing', async () => {
    const now = Date.now();
    const processDirectory = await mkdtemp(join(tmpdir(), 'ifnet-missing-reuse-'));
    temporaryDirectories.push(processDirectory);
    const processLog = join(processDirectory, 'process.log');
    const externalServices = createSuccessfulExternalServices({ now: vi.fn(() => now) });
    const harness = await createHttpHarness({
      externalServices,
      workerEnvironment: {
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const previewToken = await createPreviewToken(harness, '203.0.113.83');
    const task = await createTask(harness, previewToken, '203.0.113.83');
    await waitForStatus(harness, task, '203.0.113.83', 'completed');

    const orphanDirectory = join(harness.downloadsDirectory, 'orphan-after-crash');
    await mkdir(orphanDirectory);
    await writeFile(join(orphanDirectory, 'video.mp4'), 'orphan');
    await rm(join(harness.downloadsDirectory, task.taskId, 'video.mp4'));

    const restartedApi = await harness.createApi(externalServices);
    await expect(access(orphanDirectory)).rejects.toThrow();
    const reconciled = await restartedApi.inject({
      headers: { authorization: `Bearer ${task.taskToken}` },
      method: 'GET',
      remoteAddress: '203.0.113.83',
      url: `/api/tasks/${task.taskId}`,
    });
    expect(reconciled.statusCode).toBe(200);
    expect(reconciled.json()).toMatchObject({ expiresInSeconds: 0, status: 'expired' });

    const download = await restartedApi.inject({
      headers: { authorization: `Bearer ${task.taskToken}`, range: 'bytes=0-3' },
      method: 'GET',
      remoteAddress: '203.0.113.83',
      url: `/api/tasks/${task.taskId}/download`,
    });
    expect(download.statusCode).toBe(401);

    const replacementResponse = await restartedApi.inject({
      method: 'POST',
      payload: { previewToken },
      remoteAddress: '203.0.113.84',
      url: '/api/tasks',
    });
    expect(replacementResponse.statusCode).toBe(201);
    const replacement = createdTaskFromResponse(replacementResponse);
    await waitForStatus(harness, replacement, '203.0.113.84', 'completed');
    const processEvents = await readFile(processLog, 'utf8');
    expect(processEvents.match(/download:start/g)).toHaveLength(2);
    expect(processEvents.match(/merge:start/g)).toHaveLength(2);
  });
});

async function createPreviewToken(harness: HttpHarness, remoteAddress: string): Promise<string> {
  const preview = await harness.app.inject({
    method: 'POST',
    payload: { url: 'https://weibo.com/tv/show/1034:file-lifecycle' },
    remoteAddress,
    url: '/api/previews',
  });
  expect(preview.statusCode).toBe(200);
  return preview.json().previewToken as string;
}

function visitorOwner(clientIp: string): string {
  return createVisitorIdentity(clientIp).taskOwner;
}

async function createTask(
  harness: HttpHarness,
  previewToken: string,
  remoteAddress: string,
): Promise<CreatedTask> {
  const response = await harness.app.inject({
    method: 'POST',
    payload: { previewToken },
    remoteAddress,
    url: '/api/tasks',
  });
  expect(response.statusCode).toBe(201);
  return createdTaskFromResponse(response);
}

async function expectPathToDisappear(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await access(path);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${path} to be removed`);
}

async function expectJobToDisappear(
  queue: Queue<DownloadJobData, DownloadJobResult, 'download'>,
  taskId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!(await queue.getJob(taskId))) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for job ${taskId} to be removed`);
}

async function waitForFailedJob(
  queue: Queue<DownloadJobData, DownloadJobResult, 'download'>,
  taskId: string,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = await queue.getJob(taskId);
    if (job && (await job.getState()) === 'failed') return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for job ${taskId} to fail`);
}
