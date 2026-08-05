import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DOWNLOAD_EXPIRED_KEY_PREFIX,
  DOWNLOAD_QUEUE_NAME,
  DOWNLOAD_REUSED_TASK_KEY_PREFIX,
  type DownloadJobData,
  type DownloadJobResult,
} from '@ifnet/contracts';

import { createIdentityAdministration } from '../src/identity/administration.js';
import { createIdentityModule } from '../src/identity/identity-module.js';
import { MemoryIdentityRepository } from '../src/identity/memory-repository.js';
import { createSuccessfulExternalServices } from './support/external-services.js';
import { createdTaskFromResponse, type CreatedTask } from './support/download-tasks.js';
import { createHttpHarness, type HttpHarness } from './support/http-harness.js';
import { createSuccessfulVideoInspection } from './support/video-inspection.js';

const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
const harnesses: HttpHarness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

describe('task ownership V2', () => {
  it('lets a member query, cancel, reuse, expire, and download across IPs while isolating members', async () => {
    let now = Date.now();
    const repository = new MemoryIdentityRepository();
    const administration = createIdentityAdministration(repository);
    const owner = await administration.createMember({ displayName: '任务所有者', now });
    const other = await administration.createMember({ displayName: '其他成员', now });
    const ownerCredential = await administration.issueCredential({
      label: '所有者设备',
      memberId: owner.id,
      now,
    });
    const otherCredential = await administration.issueCredential({
      label: '其他设备',
      memberId: other.id,
      now,
    });
    const identity = createIdentityModule(repository);
    const ownerSession = cookieValue(
      (
        await identity.createSession({
          accessKey: ownerCredential.accessKey,
          clientIp: '203.0.113.10',
          now,
        })
      ).setCookie,
    );
    const otherSession = cookieValue(
      (
        await identity.createSession({
          accessKey: otherCredential.accessKey,
          clientIp: '203.0.113.11',
          now,
        })
      ).setCookie,
    );
    const harness = await createHttpHarness({
      cleanupIntervalMs: 25,
      externalServices: createSuccessfulExternalServices({
        inspectVideo: vi.fn(async ({ url }) => ({
          ...createSuccessfulVideoInspection(),
          videoId: url.pathname.split(':').at(-1) ?? url.href,
        })),
        now: vi.fn(() => now),
      }),
      identity,
      workerEnvironment: {
        FAKE_DOWNLOAD_DELAY_MS: '300',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const previewToken = await createPreviewToken(
      harness,
      ownerSession,
      '203.0.113.20',
      'member-owned-completed',
    );
    const task = await createTask(harness, previewToken, ownerSession, '203.0.113.20');
    const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(DOWNLOAD_QUEUE_NAME, {
      connection: { url: harness.redisUrl },
    });
    const redis = new Redis(harness.redisUrl);

    try {
      const queuedJob = await queue.getJob(task.taskId);
      expect(queuedJob?.data).toMatchObject({
        authorizationVersion: 2,
        ownerSubject: `member:${owner.id}`,
      });
      expect(queuedJob?.data).not.toHaveProperty('clientIp');

      expect(
        (await requestTask(harness, 'GET', task, otherSession, '198.51.100.30')).statusCode,
      ).toBe(401);

      const completed = await waitForTaskStatus(
        harness,
        task,
        ownerSession,
        '198.51.100.20',
        'completed',
      );
      expect(completed.statusCode).toBe(200);
      expect(
        (await requestTask(harness, 'GET', task, ownerSession, '192.0.2.20', '/download'))
          .statusCode,
      ).toBe(200);
      expect(
        (await requestTask(harness, 'GET', task, otherSession, '192.0.2.30', '/download'))
          .statusCode,
      ).toBe(401);

      const reused = await createTask(harness, previewToken, ownerSession, '192.0.2.21');
      expect(await redis.get(`${DOWNLOAD_REUSED_TASK_KEY_PREFIX}${reused.taskId}`)).toContain(
        `"ownerSubject":"member:${owner.id}"`,
      );
      expect(
        (await waitForTaskStatus(harness, reused, ownerSession, '198.51.100.21', 'completed'))
          .statusCode,
      ).toBe(200);

      const cancelPreview = await createPreviewToken(
        harness,
        ownerSession,
        '203.0.113.20',
        'member-owned-cancelled',
      );
      const cancellable = await createTask(harness, cancelPreview, ownerSession, '203.0.113.20');
      await waitForTaskStatus(harness, cancellable, ownerSession, '198.51.100.22', 'downloading');
      expect(
        (await requestTask(harness, 'DELETE', cancellable, otherSession, '192.0.2.31')).statusCode,
      ).toBe(401);
      const cancelled = await requestTask(
        harness,
        'DELETE',
        cancellable,
        ownerSession,
        '192.0.2.22',
      );
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json()).toMatchObject({ status: 'cancelled' });

      now = Date.parse(completed.json().expiresAt as string);
      await vi.waitFor(async () =>
        expect(await redis.get(`${DOWNLOAD_EXPIRED_KEY_PREFIX}${task.taskId}`)).not.toBeNull(),
      );
      const expired = await requestTask(harness, 'GET', task, ownerSession, '203.0.113.99');
      expect(expired.statusCode).toBe(200);
      expect(expired.json()).toMatchObject({ status: 'expired' });
      expect(
        JSON.parse((await redis.get(`${DOWNLOAD_EXPIRED_KEY_PREFIX}${task.taskId}`)) ?? '{}'),
      ).toMatchObject({
        authorizationVersion: 2,
        ownerSubject: `member:${owner.id}`,
      });
    } finally {
      redis.disconnect();
      await queue.close();
    }
  });

  it('keeps visitor V2 tasks bound to the original IP', async () => {
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
    });
    harnesses.push(harness);
    const previewToken = await createPreviewToken(
      harness,
      undefined,
      '203.0.113.40',
      'visitor-owned',
    );
    const task = await createTask(harness, previewToken, undefined, '203.0.113.40');

    expect((await requestTask(harness, 'GET', task, undefined, '203.0.113.40')).statusCode).toBe(
      200,
    );
    expect((await requestTask(harness, 'GET', task, undefined, '198.51.100.40')).statusCode).toBe(
      401,
    );
  });
});

async function createPreviewToken(
  harness: HttpHarness,
  sessionCookie: string | undefined,
  remoteAddress: string,
  videoId: string,
): Promise<string> {
  const response = await harness.app.inject({
    headers: sessionCookie ? { cookie: sessionCookie } : undefined,
    method: 'POST',
    payload: { url: `https://weibo.com/tv/show/1034:${videoId}` },
    remoteAddress,
    url: '/api/previews',
  });
  expect(response.statusCode).toBe(200);
  return response.json().previewToken as string;
}

async function createTask(
  harness: HttpHarness,
  previewToken: string,
  sessionCookie: string | undefined,
  remoteAddress: string,
): Promise<CreatedTask> {
  const response = await harness.app.inject({
    headers: sessionCookie ? { cookie: sessionCookie } : undefined,
    method: 'POST',
    payload: { previewToken },
    remoteAddress,
    url: '/api/tasks',
  });
  expect(response.statusCode).toBe(201);
  return createdTaskFromResponse(response);
}

function requestTask(
  harness: HttpHarness,
  method: 'DELETE' | 'GET',
  task: CreatedTask,
  sessionCookie: string | undefined,
  remoteAddress: string,
  suffix = '',
) {
  return requestTaskFrom(harness.app, method, task, remoteAddress, sessionCookie, suffix);
}

function requestTaskFrom(
  app: HttpHarness['app'],
  method: 'DELETE' | 'GET',
  task: CreatedTask,
  remoteAddress: string,
  sessionCookie?: string,
  suffix = '',
) {
  return app.inject({
    headers: {
      authorization: `Bearer ${task.taskToken}`,
      ...(sessionCookie ? { cookie: sessionCookie } : {}),
    },
    method,
    remoteAddress,
    url: `/api/tasks/${task.taskId}${suffix}`,
  });
}

async function waitForTaskStatus(
  harness: HttpHarness,
  task: CreatedTask,
  sessionCookie: string,
  remoteAddress: string,
  status: string,
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await requestTask(harness, 'GET', task, sessionCookie, remoteAddress);
    if (response.statusCode === 200 && response.json().status === status) return response;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for task ${task.taskId} to reach ${status}`);
}

function cookieValue(setCookie: string): string {
  return setCookie.split(';', 1)[0]!;
}
