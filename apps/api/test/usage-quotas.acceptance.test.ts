import { createHash, randomUUID } from 'node:crypto';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';

import { createRedisDownloadAccountingStore } from '@ifnet/download-accounting';

import { createIdentityAdministration } from '../src/identity/administration.js';
import { createIdentityModule } from '../src/identity/identity-module.js';
import { MemoryIdentityRepository } from '../src/identity/memory-repository.js';
import { createPrivilegedQuotaPolicy } from '../src/runtime/privileged-quota.js';
import { createSuccessfulExternalServices } from './support/external-services.js';
import { createHttpHarness, type HttpHarness } from './support/http-harness.js';
import {
  createdTaskFromResponse,
  waitForStatus as waitForTaskStatusResponse,
  waitForTask,
  type CreatedTask,
} from './support/download-tasks.js';
import { createSuccessfulVideoInspection } from './support/video-inspection.js';

const harnesses: HttpHarness[] = [];
const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

describe('download usage quotas', () => {
  it('counts tasks only after enqueue and enforces the per-IP minute and Shanghai-day limits', async () => {
    let now = Math.floor(Date.now() / 60_000) * 60_000;
    const resetsAt = nextShanghaiReset(now);
    const clientIp = '203.0.113.60';
    const harness = await createQuotaHarness(() => now);
    harnesses.push(harness);

    const initial = await harness.app.inject({
      method: 'GET',
      remoteAddress: clientIp,
      url: '/api/tasks/quota',
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      dailyRemaining: 5,
      globalQueueRemaining: 50,
      minuteRemaining: 5,
      resetsAt: new Date(resetsAt).toISOString(),
    });

    const previewToken = await createPreviewToken(harness, clientIp);
    for (let index = 0; index < 5; index += 1) {
      const created = await createTask(harness, previewToken, clientIp);
      expect(created.statusCode).toBe(201);
      expect(created.json().quota).toMatchObject({
        dailyRemaining: 4 - index,
        minuteRemaining: 4 - index,
      });
      await waitForTerminalTask(harness, createdTaskFromResponse(created), clientIp);
    }

    const minuteLimited = await createTask(harness, previewToken, clientIp);
    expect(minuteLimited.statusCode).toBe(429);
    expect(minuteLimited.headers['retry-after']).toBe('60');
    expect(minuteLimited.json()).toMatchObject({
      error: {
        code: 'TASK_MINUTE_LIMIT',
        message: '下载任务创建过于频繁，请稍后重试。',
        retryAfterSeconds: 60,
      },
      quota: { dailyRemaining: 0, minuteRemaining: 0 },
    });

    now += 60_000;
    const dailyLimited = await createTask(harness, previewToken, clientIp);
    expect(dailyLimited.statusCode).toBe(429);
    expect(dailyLimited.headers['retry-after']).toBe(String((resetsAt - now) / 1_000));
    expect(dailyLimited.json()).toMatchObject({
      error: {
        code: 'TASK_DAILY_LIMIT',
        message: '今天的下载任务次数已用完，请在额度重置后重试。',
      },
      quota: { dailyRemaining: 0, minuteRemaining: 5 },
    });
  });

  it('applies privileged download limits without changing ordinary IP limits', async () => {
    const now = Date.now();
    const privilegedIp = '203.0.113.80';
    const harness = await createQuotaHarness(() => now);
    harnesses.push(harness);
    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: 1 });
    const accounting = createRedisDownloadAccountingStore(redis, 'privileged-quota-test', {
      resolveRateLimits: (clientIp) =>
        clientIp === privilegedIp ? { dailyLimit: 7, minuteLimit: 7 } : undefined,
    });

    try {
      expect(await accounting.getQuota(privilegedIp, now)).toMatchObject({
        dailyRemaining: 7,
        minuteRemaining: 7,
      });
      expect(await accounting.getQuota('203.0.113.81', now)).toMatchObject({
        dailyRemaining: 5,
        minuteRemaining: 5,
      });

      for (let attempt = 0; attempt < 7; attempt += 1) {
        const taskId = randomUUID();
        const admission = await accounting.admit({
          cacheKey: `privileged-video-${attempt}:mp4-1080p`,
          estimatedBytes: 120 * 1024 ** 2,
          now,
          pendingExpiresAt: now + 30_000,
          taskId,
          usageSubject: privilegedIp,
        });
        expect(admission.allowed).toBe(true);
        await accounting.commitAdmission(taskId);
        await accounting.settleFailed(taskId);
      }

      expect(await accounting.getQuota(privilegedIp, now)).toMatchObject({
        dailyRemaining: 0,
        minuteRemaining: 0,
      });
      expect(
        await accounting.admit({
          cacheKey: 'privileged-video-limited:mp4-1080p',
          estimatedBytes: 120 * 1024 ** 2,
          now,
          pendingExpiresAt: now + 30_000,
          taskId: randomUUID(),
          usageSubject: privilegedIp,
        }),
      ).toMatchObject({ allowed: false, limit: 'minute' });
    } finally {
      redis.disconnect();
    }
  });

  it('shares member preview and download usage across IPs and sessions while isolating other subjects', async () => {
    const now = Date.UTC(2026, 7, 5, 8);
    const repository = new MemoryIdentityRepository();
    const administration = createIdentityAdministration(repository);
    const firstMember = await administration.createMember({ displayName: '成员一', now });
    const secondMember = await administration.createMember({ displayName: '成员二', now });
    const firstCredential = await administration.issueCredential({
      label: '设备一',
      memberId: firstMember.id,
      now,
    });
    const secondCredential = await administration.issueCredential({
      label: '设备二',
      memberId: firstMember.id,
      now,
    });
    const isolatedCredential = await administration.issueCredential({
      label: '隔离设备',
      memberId: secondMember.id,
      now,
    });
    const baseIdentity = createIdentityModule(repository);
    let resolveCalls = 0;
    const identity = {
      ...baseIdentity,
      resolveRequest: async (input: Parameters<typeof baseIdentity.resolveRequest>[0]) => {
        resolveCalls += 1;
        return baseIdentity.resolveRequest(input);
      },
    };
    const firstSession = sessionCookie(
      (
        await identity.createSession({
          accessKey: firstCredential.accessKey,
          clientIp: '203.0.113.10',
          now,
        })
      ).setCookie,
    );
    const secondSession = sessionCookie(
      (
        await identity.createSession({
          accessKey: secondCredential.accessKey,
          clientIp: '203.0.113.11',
          now,
        })
      ).setCookie,
    );
    const isolatedSession = sessionCookie(
      (
        await identity.createSession({
          accessKey: isolatedCredential.accessKey,
          clientIp: '203.0.113.12',
          now,
        })
      ).setCookie,
    );
    const privilegedVisitorIp = '203.0.113.99';
    const quotaPolicy = createPrivilegedQuotaPolicy({
      PRIVILEGED_DOWNLOAD_DAILY_LIMIT: '2',
      PRIVILEGED_DOWNLOAD_MINUTE_LIMIT: '2',
      PRIVILEGED_IPS: privilegedVisitorIp,
      PRIVILEGED_PREVIEW_DAILY_LIMIT: '2',
      PRIVILEGED_PREVIEW_MINUTE_LIMIT: '2',
    });
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      identity,
      quotaPolicy,
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const beforeResolve = resolveCalls;
    const firstPreview = await createPreview(
      harness,
      firstSession,
      '203.0.113.20',
      '5054085358092301',
    );
    expect(resolveCalls).toBe(beforeResolve + 1);
    expect(firstPreview.statusCode).toBe(200);
    expect(firstPreview.json().quota).toMatchObject({ dailyRemaining: 1, minuteRemaining: 1 });

    const secondPreview = await createPreview(
      harness,
      secondSession,
      '198.51.100.20',
      '5054085358092302',
    );
    expect(secondPreview.statusCode).toBe(200);
    expect(secondPreview.json().quota).toMatchObject({ dailyRemaining: 0, minuteRemaining: 0 });

    const changedIpPreview = await createPreview(
      harness,
      firstSession,
      '192.0.2.20',
      '5054085358092303',
    );
    expect(changedIpPreview.statusCode).toBe(429);
    expect(changedIpPreview.json()).toMatchObject({
      error: { code: 'PREVIEW_MINUTE_LIMIT' },
      quota: { dailyRemaining: 0, minuteRemaining: 0 },
    });

    const isolatedPreview = await createPreview(
      harness,
      isolatedSession,
      '203.0.113.21',
      '5054085358092304',
    );
    expect(isolatedPreview.statusCode).toBe(200);
    expect(isolatedPreview.json().quota).toMatchObject({ dailyRemaining: 1, minuteRemaining: 1 });

    const visitorPreview = await createPreview(
      harness,
      undefined,
      '203.0.113.30',
      '5054085358092305',
    );
    expect(visitorPreview.json().quota).toMatchObject({ dailyRemaining: 19, minuteRemaining: 9 });
    const otherVisitorPreview = await createPreview(
      harness,
      undefined,
      '203.0.113.31',
      '5054085358092306',
    );
    expect(otherVisitorPreview.json().quota).toMatchObject({
      dailyRemaining: 19,
      minuteRemaining: 9,
    });
    const privilegedVisitorPreview = await createPreview(
      harness,
      undefined,
      privilegedVisitorIp,
      '5054085358092307',
    );
    expect(privilegedVisitorPreview.json().quota).toMatchObject({
      dailyRemaining: 1,
      minuteRemaining: 1,
    });

    const previewToken = firstPreview.json().previewToken as string;
    const firstTask = await createTaskWithSession(
      harness,
      previewToken,
      firstSession,
      '203.0.113.20',
    );
    expect(firstTask.statusCode).toBe(201);

    const secondTask = await createTaskWithSession(
      harness,
      previewToken,
      secondSession,
      '198.51.100.20',
    );
    expect(secondTask.statusCode).toBe(201);
    expect(await getQuotaWithSession(harness, firstSession, '192.0.2.20')).toMatchObject({
      dailyRemaining: 0,
      minuteRemaining: 0,
    });
    expect(await getQuotaWithSession(harness, isolatedSession, '203.0.113.21')).toMatchObject({
      dailyRemaining: 2,
      minuteRemaining: 2,
    });
    expect(await getQuota(harness, '203.0.113.30')).toMatchObject({
      dailyRemaining: 5,
      minuteRemaining: 5,
    });
    expect(await getQuota(harness, privilegedVisitorIp)).toMatchObject({
      dailyRemaining: 2,
      minuteRemaining: 2,
    });
  });

  it('reconciles an expired admission left behind before BullMQ enqueue', async () => {
    const now = Date.now();
    const clientIp = '203.0.113.72';
    const harness = await createQuotaHarness(() => now);
    harnesses.push(harness);
    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: 1 });
    const accounting = createRedisDownloadAccountingStore(redis);
    try {
      const admission = await accounting.admit({
        cacheKey: 'abandoned-video:mp4-1080p',
        estimatedBytes: 120 * 1024 ** 2,
        now,
        pendingExpiresAt: Date.now() - 1,
        taskId: randomUUID(),
        usageSubject: clientIp,
      });
      expect(admission.allowed).toBe(true);
      expect((await accounting.getQuota(clientIp, now)).globalBytesRemaining).toBe(
        10 * 1024 ** 3 - 120 * 1024 ** 2,
      );

      expect(await getQuota(harness, clientIp)).toMatchObject({
        dailyRemaining: 5,
        globalBytesRemaining: 10 * 1024 ** 3,
        minuteRemaining: 5,
      });
    } finally {
      redis.disconnect();
    }
  });

  it('cleans pre-V2 accounting records that still use IP queue field names', async () => {
    const now = Date.now();
    const harness = await createQuotaHarness(() => now);
    harnesses.push(harness);
    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: 1 });
    const accounting = createRedisDownloadAccountingStore(redis);
    const minuteKey = 'download-accounting:quota:minute:legacy:minute';
    const dailyKey = 'download-accounting:quota:daily:legacy:day';
    const bytesKey = 'download-accounting:bytes:legacy-day';
    const globalQueuedKey = 'download-accounting:queued:global';
    const ipQueuedKey = 'download-accounting:queued:ip:legacy';
    const globalOutstandingKey = 'download-accounting:outstanding:global';
    const ipOutstandingKey = 'download-accounting:outstanding:ip:legacy';
    const pendingAdmissionsKey = 'download-accounting:admissions:pending';

    async function seedLegacyTask(taskId: string, state: 'pending' | 'queued') {
      const taskKey = `download-accounting:task:${taskId}`;
      await redis
        .multi()
        .set(minuteKey, 1)
        .set(dailyKey, 1)
        .set(bytesKey, 1024)
        .zadd(globalQueuedKey, now, taskId)
        .zadd(ipQueuedKey, now, taskId)
        .zadd(globalOutstandingKey, now, taskId)
        .zadd(ipOutstandingKey, now, taskId)
        .zadd(pendingAdmissionsKey, now, taskId)
        .hset(taskKey, {
          artifactKey: `download-accounting:artifact:${taskId}`,
          bytesKey,
          cacheHit: '0',
          dailyKey,
          followerKey: '',
          generationKey: `download-accounting:generation:${taskId}`,
          globalOutstandingKey,
          globalQueuedKey,
          ipOutstandingKey,
          ipQueuedKey,
          minuteKey,
          pendingAdmissionsKey,
          reservation: '1024',
          state,
        })
        .exec();
      return taskKey;
    }

    try {
      const pendingTaskId = randomUUID();
      const pendingTaskKey = await seedLegacyTask(pendingTaskId, 'pending');
      await expect(accounting.rollbackAdmission(pendingTaskId)).resolves.toBeUndefined();
      expect(await redis.exists(pendingTaskKey)).toBe(0);
      expect(await redis.zscore(ipQueuedKey, pendingTaskId)).toBeNull();
      expect(await redis.zscore(ipOutstandingKey, pendingTaskId)).toBeNull();

      const queuedTaskId = randomUUID();
      const queuedTaskKey = await seedLegacyTask(queuedTaskId, 'queued');
      await expect(accounting.markActive(queuedTaskId)).resolves.toBeUndefined();
      expect(await accounting.getTaskState(queuedTaskId)).toBe('active');
      expect(await redis.zscore(ipQueuedKey, queuedTaskId)).toBeNull();

      await expect(accounting.settleFailed(queuedTaskId)).resolves.toBeUndefined();
      expect(await accounting.getTaskState(queuedTaskId)).toBe('settled');
      expect(await redis.zscore(ipOutstandingKey, queuedTaskId)).toBeNull();
      expect(await redis.exists(queuedTaskKey)).toBe(1);
    } finally {
      redis.disconnect();
    }
  });

  it('keeps a real queued task when admission confirmation returns an ambiguous failure', async () => {
    const now = Date.now();
    const clientIp = '203.0.113.73';
    let commitAttempts = 0;
    const harness = await createHttpHarness({
      createDownloadAccounting: (redis) => {
        const delegate = createRedisDownloadAccountingStore(redis);
        return {
          ...delegate,
          commitAdmission: async (taskId) => {
            commitAttempts += 1;
            if (commitAttempts === 1) throw new Error('ambiguous commit response');
            await delegate.commitAdmission(taskId);
          },
        };
      },
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      workerEnvironment: {
        FAKE_DOWNLOAD_HANG: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const previewToken = await createPreviewToken(harness, clientIp);

    const created = await createTask(harness, previewToken, clientIp);

    expect(created.statusCode).toBe(201);
    expect(commitAttempts).toBe(2);
    expect(await getQuota(harness, clientIp)).toMatchObject({
      dailyRemaining: 4,
      minuteRemaining: 4,
    });
  });

  it('atomically limits each usage subject to two queued tasks and the global queue to fifty', async () => {
    const now = Date.now();
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({
        inspectVideo: vi.fn(async ({ url }) => ({
          ...createSuccessfulVideoInspection(),
          videoId: url.pathname.split(':').at(-1) ?? url.href,
        })),
        now: vi.fn(() => now),
      }),
      workerEnvironment: {
        FAKE_DOWNLOAD_HANG: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const secondApi = await harness.createApi(
      createSuccessfulExternalServices({ now: vi.fn(() => now) }),
    );
    const previewToken = await createPreviewToken(
      harness,
      '203.0.113.61',
      'https://weibo.com/tv/show/1034:active',
    );

    const active = await createTask(harness, previewToken, '203.0.113.61');
    expect(active.statusCode).toBe(201);
    await waitForTaskStatus(
      harness,
      createdTaskFromResponse(active),
      '203.0.113.61',
      'downloading',
    );

    for (const videoId of ['queued-one', 'queued-two']) {
      const queuedPreview = await createPreviewToken(
        harness,
        '203.0.113.61',
        `https://weibo.com/tv/show/1034:${videoId}`,
      );
      expect((await createTask(harness, queuedPreview, '203.0.113.61')).statusCode).toBe(201);
    }
    const limitedPreview = await createPreviewToken(
      harness,
      '203.0.113.61',
      'https://weibo.com/tv/show/1034:limited',
    );
    const subjectLimited = await createTask(harness, limitedPreview, '203.0.113.61');
    expect(subjectLimited.statusCode).toBe(429);
    expect(subjectLimited.headers['retry-after']).toBe('2');
    expect(subjectLimited.json()).toMatchObject({
      error: { code: 'TASK_SUBJECT_QUEUE_LIMIT' },
    });

    const competitorPreviews: string[] = [];
    for (let index = 0; index < 49; index += 1) {
      competitorPreviews.push(
        await createPreviewToken(
          harness,
          `198.51.100.${index + 1}`,
          `https://weibo.com/tv/show/1034:competitor-${index + 1}`,
        ),
      );
    }
    const competitors = competitorPreviews.map((competitorPreview, index) => {
      const app = index % 2 === 0 ? harness.app : secondApi;
      return app.inject({
        method: 'POST',
        payload: { previewToken: competitorPreview },
        remoteAddress: `198.51.100.${index + 1}`,
        url: '/api/tasks',
      });
    });
    const responses = await Promise.all(competitors);
    expect(responses.filter((response) => response.statusCode === 201)).toHaveLength(48);
    const queueFull = responses.find((response) => response.statusCode === 503);
    expect(queueFull?.headers['retry-after']).toBe('2');
    expect(queueFull?.json()).toMatchObject({
      error: { code: 'DOWNLOAD_QUEUE_FULL', retryAfterSeconds: 2 },
      quota: { globalQueueRemaining: 0 },
    });
  });

  it('corrects the byte reservation on completion and does not charge a cached file twice', async () => {
    const now = Date.now();
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      workerEnvironment: {
        FAKE_DOWNLOAD_DELAY_MS: '300',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const firstIp = '203.0.113.62';
    const previewToken = await createPreviewToken(harness, firstIp);
    const created = await createTask(harness, previewToken, firstIp);
    expect(created.statusCode).toBe(201);
    const createdTask = createdTaskFromResponse(created);
    await waitForTaskStatus(harness, createdTask, firstIp, 'downloading');

    const reserved = await getQuota(harness, firstIp);
    expect(reserved.globalBytesRemaining).toBe(10 * 1024 ** 3 - 120 * 1024 ** 2);

    const completed = await waitForTaskStatusResponse(harness, createdTask, firstIp, 'completed');
    const actualFileSize = completed.json().fileSize as number;
    const corrected = await getQuota(harness, firstIp);
    expect(corrected.globalBytesRemaining).toBe(10 * 1024 ** 3 - actualFileSize);

    const secondIp = '203.0.113.63';
    const reused = await createTask(harness, previewToken, secondIp);
    expect(reused.statusCode).toBe(201);
    const reusedTask = createdTaskFromResponse(reused);
    expect(reused.json()).toMatchObject({
      quota: { dailyRemaining: 4 },
      taskId: expect.not.stringMatching(createdTask.taskId),
    });
    expect(reused.json()).not.toHaveProperty('taskToken');
    expect(reusedTask.taskToken).not.toBe(createdTask.taskToken);
    await waitForTaskStatus(harness, reusedTask, secondIp, 'completed');
    expect((await getQuota(harness, secondIp)).globalBytesRemaining).toBe(
      10 * 1024 ** 3 - actualFileSize,
    );

    const reusedDownload = await harness.app.inject({
      headers: { cookie: reusedTask.cookie },
      method: 'GET',
      remoteAddress: secondIp,
      url: `/api/tasks/${reusedTask.taskId}/download`,
    });
    expect(reusedDownload.statusCode).toBe(200);
    expect(reusedDownload.headers['x-accel-redirect']).toBe(
      `/protected-downloads/${createdTask.taskId}/video.mp4`,
    );
  });

  it('releases reservations after final failure or cancellation without refunding task counts', async () => {
    const now = Date.now();
    const failedHarness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      workerEnvironment: {
        FAKE_DOWNLOAD_FAIL: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(failedHarness);
    const failedIp = '203.0.113.64';
    const failedPreview = await createPreviewToken(failedHarness, failedIp);
    const failedTask = await createTask(failedHarness, failedPreview, failedIp);
    await waitForTaskStatus(failedHarness, createdTaskFromResponse(failedTask), failedIp, 'failed');
    expect(await getQuota(failedHarness, failedIp)).toMatchObject({
      dailyRemaining: 4,
      globalBytesRemaining: 10 * 1024 ** 3,
      minuteRemaining: 4,
    });

    const cancelledHarness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({
        inspectVideo: vi.fn(async ({ url }) => ({
          ...createSuccessfulVideoInspection(),
          videoId: url.href.includes('queued') ? 'queued-video' : 'active-video',
        })),
        now: vi.fn(() => now),
      }),
      workerEnvironment: {
        FAKE_DOWNLOAD_HANG: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(cancelledHarness);
    const activeIp = '203.0.113.65';
    const queuedIp = '203.0.113.66';
    const previewToken = await createPreviewToken(cancelledHarness, activeIp);
    const active = await createTask(cancelledHarness, previewToken, activeIp);
    await waitForTaskStatus(
      cancelledHarness,
      createdTaskFromResponse(active),
      activeIp,
      'downloading',
    );
    const queuedPreview = await createPreviewToken(
      cancelledHarness,
      queuedIp,
      'https://weibo.com/tv/show/1034:queued',
    );
    const queued = await createTask(cancelledHarness, queuedPreview, queuedIp);
    expect((await getQuota(cancelledHarness, queuedIp)).globalBytesRemaining).toBe(
      10 * 1024 ** 3 - 240 * 1024 ** 2,
    );

    expect(
      (await cancelTask(cancelledHarness, createdTaskFromResponse(queued), queuedIp)).statusCode,
    ).toBe(200);
    expect(await getQuota(cancelledHarness, queuedIp)).toMatchObject({
      dailyRemaining: 4,
      globalBytesRemaining: 10 * 1024 ** 3 - 120 * 1024 ** 2,
    });
    expect(
      (await cancelTask(cancelledHarness, createdTaskFromResponse(active), activeIp)).statusCode,
    ).toBe(200);
    expect(await getQuota(cancelledHarness, activeIp)).toMatchObject({
      dailyRemaining: 4,
      globalBytesRemaining: 10 * 1024 ** 3,
    });
  });

  it('releases the reservation when a stalled task reaches BullMQ final failure', async () => {
    const now = Date.now();
    const clientIp = '203.0.113.71';
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({ now: vi.fn(() => now) }),
      workerEnvironment: {
        FAKE_DOWNLOAD_HANG: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        WORKER_LOCK_DURATION_MS: '200',
        WORKER_MAX_STALLED_COUNT: '0',
        WORKER_STALLED_INTERVAL_MS: '100',
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const previewToken = await createPreviewToken(harness, clientIp);
    const created = await createTask(harness, previewToken, clientIp);
    const createdTask = createdTaskFromResponse(created);
    await waitForTaskStatus(harness, createdTask, clientIp, 'downloading');

    await harness.crashWorker();
    await harness.restartWorker();

    const failed = await waitForTaskStatusResponse(harness, createdTask, clientIp, 'failed');
    expect(failed.json()).toMatchObject({
      error: {
        code: 'DOWNLOAD_SERVER_ERROR',
        message: '服务器处理文件失败，请稍后重新创建任务。',
      },
    });
    expect(await getQuota(harness, clientIp)).toMatchObject({
      dailyRemaining: 4,
      globalBytesRemaining: 10 * 1024 ** 3,
      minuteRemaining: 4,
      storageBytesRemaining: 10 * 1024 ** 3,
    });
  });

  it('reserves 500 MB for unknown sizes and keeps cross-day accounting in its original bucket', async () => {
    let now = Math.floor(Date.now() / 60_000) * 60_000;
    const harness = await createHttpHarness({
      externalServices: createUnknownSizeExternalServices(() => now),
      workerEnvironment: {
        FAKE_DOWNLOAD_HANG: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const tasks = [];
    for (let index = 0; index < 20; index += 1) {
      const clientIp = `192.0.2.${index + 1}`;
      const previewToken = await createPreviewToken(
        harness,
        clientIp,
        `https://weibo.com/tv/show/1034:unknown-${index + 1}`,
      );
      const response = await createTask(harness, previewToken, clientIp);
      expect(response.statusCode).toBe(201);
      tasks.push(createdTaskFromResponse(response));
      if (index === 0) {
        await waitForTaskStatus(harness, tasks[0]!, '192.0.2.1', 'downloading');
      }
    }

    const exhaustedPreview = await createPreviewToken(
      harness,
      '192.0.2.30',
      'https://weibo.com/tv/show/1034:unknown-exhausted',
    );
    const exhausted = await createTask(harness, exhaustedPreview, '192.0.2.30');
    expect(exhausted.statusCode).toBe(503);
    expect(exhausted.json()).toMatchObject({
      error: { code: 'DOWNLOAD_GLOBAL_BYTES_LIMIT' },
      quota: { globalBytesRemaining: 240 * 1024 ** 2 },
    });

    now = nextShanghaiReset(now);
    expect(await getQuota(harness, '192.0.2.30')).toMatchObject({
      availability: 'available',
      dailyRemaining: 5,
      globalBytesRemaining: 10 * 1024 ** 3,
      minuteRemaining: 5,
      storageBytesRemaining: 240 * 1024 ** 2,
    });
    const nextDayPreviewToken = await createPreviewToken(
      harness,
      '192.0.2.30',
      'https://weibo.com/tv/show/1034:unknown-next-day',
    );
    const storageLimited = await createTask(harness, nextDayPreviewToken, '192.0.2.30');
    expect(storageLimited.statusCode).toBe(503);
    expect(storageLimited.json()).toMatchObject({
      error: { code: 'DOWNLOAD_STORAGE_FULL' },
      quota: { availability: 'storage_full', storageBytesRemaining: 240 * 1024 ** 2 },
    });

    expect((await cancelTask(harness, tasks[0]!, '192.0.2.1')).statusCode).toBe(200);
    const nextDay = await createTask(harness, nextDayPreviewToken, '192.0.2.30');
    expect(nextDay.statusCode).toBe(201);
    expect((await getQuota(harness, '192.0.2.30')).globalBytesRemaining).toBe(
      10 * 1024 ** 3 - 500 * 1024 ** 2,
    );
    expect((await getQuota(harness, '192.0.2.30')).globalBytesRemaining).toBe(
      10 * 1024 ** 3 - 500 * 1024 ** 2,
    );
  });

  it('marks a reused task expired when its source artifact expires', async () => {
    let now = Date.now();
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({
        inspectVideo: vi.fn(async ({ url }) => ({
          ...createSuccessfulVideoInspection(),
          videoId: url.href.includes('second') ? 'second-video' : 'first-video',
        })),
        now: vi.fn(() => now),
      }),
      workerEnvironment: {
        FAKE_DOWNLOAD_DELAY_MS: '250',
        FAKE_MERGE_DELAY_MS: '250',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const firstIp = '203.0.113.67';
    const firstPreview = await createPreviewToken(harness, firstIp);
    const first = await createTask(harness, firstPreview, firstIp);
    const firstTask = createdTaskFromResponse(first);
    const firstCompleted = await waitForTaskStatusResponse(
      harness,
      firstTask,
      firstIp,
      'completed',
    );

    const blockerIp = '203.0.113.68';
    const blockerPreview = await createPreviewToken(
      harness,
      blockerIp,
      'https://weibo.com/tv/show/1034:second',
    );
    const blocker = await createTask(harness, blockerPreview, blockerIp);
    await waitForTaskStatus(harness, createdTaskFromResponse(blocker), blockerIp, 'downloading');

    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: 1 });
    try {
      const artifactKey = `download-accounting:artifact:${createHash('sha256')
        .update('first-video:mp4-1080p')
        .digest('hex')}`;
      await redis.set(
        artifactKey,
        JSON.stringify({
          expiresAt: now + 100,
          fileName: '测试视频.mp4',
          fileSize: firstCompleted.json().fileSize,
          storageTaskId: firstTask.taskId,
        }),
        'PX',
        5_000,
      );
      const reusedIp = '203.0.113.69';
      const reused = await createTask(harness, firstPreview, reusedIp);
      expect(reused.statusCode).toBe(201);
      now += 100;
      const expired = await waitForTaskStatusResponse(
        harness,
        createdTaskFromResponse(reused),
        reusedIp,
        'expired',
      );
      expect(expired.json()).toMatchObject({ expiresInSeconds: 0, status: 'expired' });
      expect((await getQuota(harness, reusedIp)).dailyRemaining).toBe(4);
    } finally {
      redis.disconnect();
    }
  });

  it('releases the reservation when task directory initialization fails', async () => {
    const now = Date.now();
    const clientIp = '203.0.113.70';
    const harness = await createQuotaHarness(() => now);
    harnesses.push(harness);
    await chmod(harness.downloadsDirectory, 0o500);
    try {
      const previewToken = await createPreviewToken(harness, clientIp);
      const task = await createTask(harness, previewToken, clientIp);
      expect(task.statusCode).toBe(201);
      await waitForTaskStatus(harness, createdTaskFromResponse(task), clientIp, 'failed');
      expect(await getQuota(harness, clientIp)).toMatchObject({
        dailyRemaining: 4,
        globalBytesRemaining: 10 * 1024 ** 3,
      });
    } finally {
      await chmod(harness.downloadsDirectory, 0o700);
    }
  });
});

async function createQuotaHarness(now: () => number): Promise<HttpHarness> {
  return createHttpHarness({
    externalServices: createSuccessfulExternalServices({ now: vi.fn(now) }),
    workerEnvironment: {
      FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
      YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
    },
  });
}

function createUnknownSizeExternalServices(now: () => number) {
  return createSuccessfulExternalServices({
    inspectVideo: vi.fn(async ({ url }) => {
      const inspection = createSuccessfulVideoInspection();
      return {
        ...inspection,
        formats: inspection.formats.map((format) => ({ ...format, estimatedBytes: null })),
        videoId: url.pathname.split(':').at(-1) ?? url.href,
      };
    }),
    now: vi.fn(now),
  });
}

function nextShanghaiReset(now: number): number {
  const offset = 8 * 60 * 60 * 1_000;
  const day = Math.floor((now + offset) / (24 * 60 * 60 * 1_000));
  return (day + 1) * 24 * 60 * 60 * 1_000 - offset;
}

async function createPreviewToken(
  harness: HttpHarness,
  remoteAddress: string,
  url = 'https://weibo.com/tv/show/1034:5054085358092320',
): Promise<string> {
  const preview = await harness.app.inject({
    method: 'POST',
    payload: { url },
    remoteAddress,
    url: '/api/previews',
  });
  expect(preview.statusCode).toBe(200);
  return preview.json().previewToken as string;
}

function createPreview(
  harness: HttpHarness,
  cookie: string | undefined,
  remoteAddress: string,
  videoId: string,
) {
  return harness.app.inject({
    headers: cookie ? { cookie } : undefined,
    method: 'POST',
    payload: { url: `https://weibo.com/tv/show/1034:${videoId}` },
    remoteAddress,
    url: '/api/previews',
  });
}

function createTask(harness: HttpHarness, previewToken: string, remoteAddress: string) {
  return harness.app.inject({
    method: 'POST',
    payload: { previewToken },
    remoteAddress,
    url: '/api/tasks',
  });
}

function createTaskWithSession(
  harness: HttpHarness,
  previewToken: string,
  cookie: string,
  remoteAddress: string,
) {
  return harness.app.inject({
    headers: { cookie },
    method: 'POST',
    payload: { previewToken },
    remoteAddress,
    url: '/api/tasks',
  });
}

function cancelTask(harness: HttpHarness, task: CreatedTask, remoteAddress: string) {
  return harness.app.inject({
    headers: task.cookie ? { cookie: task.cookie } : { authorization: `Bearer ${task.taskToken}` },
    method: 'DELETE',
    remoteAddress,
    url: `/api/tasks/${task.taskId}`,
  });
}

async function getQuota(harness: HttpHarness, remoteAddress: string) {
  const response = await harness.app.inject({
    method: 'GET',
    remoteAddress,
    url: '/api/tasks/quota',
  });
  expect(response.statusCode).toBe(200);
  return response.json() as {
    dailyRemaining: number;
    globalBytesRemaining: number;
    globalQueueRemaining: number;
    minuteRemaining: number;
    resetsAt: string;
    storageBytesRemaining: number;
  };
}

async function getQuotaWithSession(harness: HttpHarness, cookie: string, remoteAddress: string) {
  const response = await harness.app.inject({
    headers: { cookie },
    method: 'GET',
    remoteAddress,
    url: '/api/tasks/quota',
  });
  expect(response.statusCode).toBe(200);
  return response.json() as {
    dailyRemaining: number;
    globalBytesRemaining: number;
    globalQueueRemaining: number;
    minuteRemaining: number;
    resetsAt: string;
    storageBytesRemaining: number;
  };
}

function sessionCookie(setCookie: string): string {
  return setCookie.split(';', 1)[0] ?? '';
}

async function waitForTerminalTask(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
): Promise<void> {
  await waitForTask(harness, task, remoteAddress, 'to reach a terminal state', (response) =>
    ['completed', 'failed'].includes(response.json().status as string),
  );
}

async function waitForTaskStatus(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  status: string,
): Promise<void> {
  await waitForTaskStatusResponse(harness, task, remoteAddress, status);
}
