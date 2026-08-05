import { access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';

import { DOWNLOAD_PROCESS_KEY_PREFIX } from '@ifnet/contracts';
import { createRedisDownloadAccountingStore } from '@ifnet/download-accounting';
import { createStructuredLogger } from '@ifnet/observability';

import { createIdentityAdministration } from '../src/identity/administration.js';
import { createIdentityModule } from '../src/identity/identity-module.js';
import { RedisIdentityRepository } from '../src/identity/redis-repository.js';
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

describe('restart recovery and observability', () => {
  it('restores queued jobs, quotas, completed authorization, and reuse after API and Redis restart', async () => {
    const processLog = join(tmpdir(), `ifnet-recovery-${Date.now()}.log`);
    const externalServices = createExternalServices();
    const harness = await createHttpHarness({
      createIdentity: (redis) => createIdentityModule(new RedisIdentityRepository(redis)),
      externalServices,
      redisPersistence: true,
      workerEnvironment: {
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const identityRedis = new Redis(harness.redisUrl, { maxRetriesPerRequest: 1 });
    identityRedis.on('error', () => undefined);
    const administration = createIdentityAdministration(new RedisIdentityRepository(identityRedis));
    const identityNow = externalServices.now();
    const member = await administration.createMember({
      displayName: '恢复验收成员',
      now: identityNow,
    });
    const activeCredential = await administration.issueCredential({
      label: '保留会话设备',
      memberId: member.id,
      now: identityNow,
    });
    const revokedCredential = await administration.issueCredential({
      label: '已撤销设备',
      memberId: member.id,
      now: identityNow,
    });
    const suspendedMember = await administration.createMember({
      displayName: '已停用成员',
      now: identityNow,
    });
    const suspendedCredential = await administration.issueCredential({
      label: '停用前设备',
      memberId: suspendedMember.id,
      now: identityNow,
    });
    const createdSession = await harness.app.inject({
      headers: writeSessionHeaders('203.0.113.90'),
      method: 'POST',
      payload: { accessKey: activeCredential.accessKey },
      url: '/api/sessions',
    });
    expect(createdSession.statusCode).toBe(201);
    const memberCookie = requireCookie(createdSession.headers['set-cookie']);
    await administration.revokeCredential(revokedCredential.credential.id, identityNow + 1);
    await administration.setMemberStatus(suspendedMember.id, 'suspended', identityNow + 2);

    const completed = await createTask(harness, '203.0.113.101', 'persistent-completed');
    await waitForStatus(harness, completed, '203.0.113.101', 'completed');
    await harness.crashWorker();
    const queued = await createTask(harness, '203.0.113.102', 'persistent-queued');

    await harness.app.close().catch((error: unknown) => {
      throw new Error('API shutdown step failed', { cause: error });
    });
    await harness.restartRedis().catch((error: unknown) => {
      throw new Error('Redis restart step failed', { cause: error });
    });
    const restartedApi = await harness.createApi(externalServices).catch((error: unknown) => {
      throw new Error('API restart step failed', { cause: error });
    });
    expect((await getTaskFrom(restartedApi, completed, '203.0.113.101')).json()).toMatchObject({
      status: 'completed',
    });
    expect((await getTaskFrom(restartedApi, queued, '203.0.113.102')).json()).toMatchObject({
      status: 'queued',
    });
    expect(
      (
        await restartedApi.inject({
          method: 'GET',
          remoteAddress: '203.0.113.102',
          url: '/api/tasks/quota',
        })
      ).json(),
    ).toMatchObject({ dailyRemaining: 4 });

    const restoredSession = await restartedApi.inject({
      headers: { cookie: memberCookie, 'x-forwarded-for': '198.51.100.90' },
      method: 'GET',
      url: '/api/session',
    });
    expect(restoredSession.json()).toMatchObject({
      displayName: '恢复验收成员',
      kind: 'member',
      memberId: member.id,
    });
    for (const [accessKey, clientIp] of [
      [revokedCredential.accessKey, '203.0.113.91'],
      [suspendedCredential.accessKey, '203.0.113.92'],
    ] as const) {
      const rejected = await restartedApi.inject({
        headers: writeSessionHeaders(clientIp),
        method: 'POST',
        payload: { accessKey },
        url: '/api/sessions',
      });
      expect(rejected.statusCode).toBe(401);
      expect(rejected.json()).toEqual({
        error: { code: 'INVALID_CREDENTIAL', message: '访问密钥无效。' },
      });
    }
    try {
      expect(await identityRedis.config('GET', 'appendonly')).toEqual(['appendonly', 'yes']);
    } finally {
      await identityRedis.quit().catch(() => identityRedis.disconnect());
    }

    await harness.restartWorker().catch((error: unknown) => {
      throw new Error('Worker restart step failed', { cause: error });
    });
    await vi.waitFor(async () => {
      expect(
        (await restartedApi.inject({ method: 'GET', url: '/api/health/ready' })).statusCode,
      ).toBe(200);
    });
    await waitForStatusFrom(restartedApi, queued, '203.0.113.102', 'completed');
    const download = await restartedApi.inject({
      headers: { authorization: `Bearer ${completed.taskToken}` },
      method: 'GET',
      remoteAddress: '203.0.113.101',
      url: `/api/tasks/${completed.taskId}/download`,
    });
    expect(download.statusCode).toBe(200);

    const reused = await createTaskFrom(restartedApi, '203.0.113.103', 'persistent-completed');
    expect((await getTaskFrom(restartedApi, reused, '203.0.113.103')).json()).toMatchObject({
      status: 'completed',
    });
    expect((await readFile(processLog, 'utf8')).match(/download:start/g)).toHaveLength(2);
    await harness.close();
    harnesses.splice(harnesses.indexOf(harness), 1);
  });

  it('terminates the orphaned media process before safely retrying a stalled task', async () => {
    const processLog = join(tmpdir(), `ifnet-worker-recovery-${Date.now()}.log`);
    const processPidFile = join(tmpdir(), `ifnet-worker-recovery-${Date.now()}.pid`);
    const harness = await createHttpHarness({
      externalServices: createExternalServices(),
      workerEnvironment: {
        FAKE_DOWNLOAD_HANG_ATTEMPTS: '1',
        FAKE_PROCESS_LOG: processLog,
        FAKE_PROCESS_PID_FILE: processPidFile,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        WORKER_LOCK_DURATION_MS: '200',
        WORKER_MAX_STALLED_COUNT: '2',
        WORKER_STALLED_INTERVAL_MS: '100',
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const task = await createTask(harness, '203.0.113.104', 'worker-interruption');
    await waitForStatus(harness, task, '203.0.113.104', 'downloading');
    const orphanedPid = Number(await waitForFile(processPidFile));
    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: 1 });
    redis.on('error', () => undefined);
    try {
      await vi.waitFor(async () =>
        expect(await redis.get(`${DOWNLOAD_PROCESS_KEY_PREFIX}${task.taskId}`)).not.toBeNull(),
      );
      await harness.crashWorker();
      expect(() => process.kill(orphanedPid, 0)).not.toThrow();

      await harness.restartWorker();
      await waitForStatus(harness, task, '203.0.113.104', 'completed');
      expect(() => process.kill(orphanedPid, 0)).toThrow();
      const processEvents = await readFile(processLog, 'utf8');
      expect(processEvents.match(/download:start/g)).toHaveLength(2);
      expect(processEvents.match(/merge:start/g)).toHaveLength(1);
      expect(await redis.get(`${DOWNLOAD_PROCESS_KEY_PREFIX}${task.taskId}`)).toBeNull();
    } finally {
      await redis.quit().catch(() => redis.disconnect());
      killProcess(orphanedPid);
    }
  });

  it('does not start media before its recovery record is durable', async () => {
    const processLog = join(tmpdir(), `ifnet-registration-gate-${Date.now()}.log`);
    const harness = await createHttpHarness({
      externalServices: createExternalServices(),
      workerEnvironment: {
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        WORKER_LOCK_DURATION_MS: '200',
        WORKER_MAX_STALLED_COUNT: '2',
        WORKER_PROCESS_REGISTRATION_DELAY_MS: '1000',
        WORKER_STALLED_INTERVAL_MS: '100',
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const task = await createTask(harness, '203.0.113.106', 'registration-gate');
    await waitForStatus(harness, task, '203.0.113.106', 'downloading');
    await new Promise((resolve) => setTimeout(resolve, 100));

    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: 1 });
    redis.on('error', () => undefined);
    try {
      expect(await redis.get(`${DOWNLOAD_PROCESS_KEY_PREFIX}${task.taskId}`)).toBeNull();
      await harness.crashWorker();
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect(await readFile(processLog, 'utf8').catch(() => '')).not.toContain('download:start');

      await harness.restartWorker();
      await waitForStatus(harness, task, '203.0.113.106', 'completed');
      expect((await readFile(processLog, 'utf8')).match(/download:start/g)).toHaveLength(1);
    } finally {
      await redis.quit().catch(() => redis.disconnect());
    }
  });

  it('counts upstream retries and stalled recoveries against one execution budget', async () => {
    const processLog = join(tmpdir(), `ifnet-combined-budget-${Date.now()}.log`);
    const harness = await createHttpHarness({
      externalServices: createExternalServices(),
      workerEnvironment: {
        FAKE_DOWNLOAD_FAIL_ATTEMPTS: '1',
        FAKE_DOWNLOAD_HANG_ATTEMPTS: '3',
        FAKE_DOWNLOAD_HANG_FROM_ATTEMPT: '2',
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        WORKER_LOCK_DURATION_MS: '200',
        WORKER_MAX_STALLED_COUNT: '2',
        WORKER_STALLED_INTERVAL_MS: '100',
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const task = await createTask(harness, '203.0.113.107', 'combined-budget');

    await waitForDownloadStarts(processLog, 2);
    await harness.crashWorker();
    await harness.restartWorker();
    await waitForDownloadStarts(processLog, 3);
    await harness.crashWorker();
    await harness.restartWorker();

    const failed = await waitForStatus(harness, task, '203.0.113.107', 'failed');
    expect(failed.json()).toMatchObject({ attempt: 3, maxAttempts: 3 });
    expect((await readFile(processLog, 'utf8')).match(/download:start/g)).toHaveLength(3);
  });

  it('repairs missing queue state and emits structured recovery logs without secrets', async () => {
    const lines: string[] = [];
    const observability = createStructuredLogger({
      service: 'api',
      write: (line) => lines.push(line),
    });
    const harness = await createHttpHarness({
      externalServices: createExternalServices(),
      observability,
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const redis = new Redis(harness.redisUrl, { maxRetriesPerRequest: 1 });
    redis.on('error', () => undefined);
    const accounting = createRedisDownloadAccountingStore(redis);
    const taskId = '250dd3e5-2587-42d7-8df8-181d7115a121';
    try {
      const admission = await accounting.admit({
        cacheKey: 'legacy-lock:mp4',
        estimatedBytes: 120 * 1024 ** 2,
        now: Date.now(),
        pendingExpiresAt: Date.now() + 30_000,
        taskId,
        usageSubject: '203.0.113.105',
      });
      expect(admission.allowed).toBe(true);
      expect(
        await accounting.reserveStorage({
          measuredDirectoryBytes: 0,
          reservationBytes: 120 * 1024 ** 2,
          taskId,
        }),
      ).toBe(true);
      await accounting.commitAdmission(taskId);

      await harness.createApi(harness.externalServices).catch((error: unknown) => {
        throw new Error('Recovery API startup failed', { cause: error });
      });
      expect(await accounting.getStorageCapacity(0)).toMatchObject({
        remainingBytes: 10 * 1024 ** 3,
        usedBytes: 0,
      });
      expect(await accounting.getQuota('203.0.113.105', Date.now())).toMatchObject({
        dailyRemaining: 4,
        globalBytesRemaining: 10 * 1024 ** 3,
      });
      expect(lines.some((line) => line.includes('recovery.missing_queue_job'))).toBe(true);
      expect(lines.some((line) => line.includes('recovery.accounting_reconciled'))).toBe(true);
      expect(lines.join('\n')).not.toContain('203.0.113.105');
      expect(lines.join('\n')).not.toContain('legacy-lock');
      expect(lines.join('\n')).not.toContain('test-preview-token-secret');
      await expect(access(join(harness.downloadsDirectory, taskId))).rejects.toThrow();
    } finally {
      await redis.quit().catch(() => redis.disconnect());
    }
  });
});

function writeSessionHeaders(clientIp: string) {
  return {
    host: 'wb.ifnet.top',
    origin: 'https://wb.ifnet.top',
    'x-forwarded-for': clientIp,
    'x-forwarded-proto': 'https',
  };
}

function requireCookie(value: number | string | string[] | undefined): string {
  const setCookie = Array.isArray(value) ? value[0] : value;
  if (typeof setCookie !== 'string') throw new Error('Expected member session cookie');
  return setCookie.split(';', 1)[0] ?? '';
}

function createExternalServices() {
  return createSuccessfulExternalServices({
    inspectVideo: vi.fn(async ({ url }) => ({
      ...createSuccessfulVideoInspection(),
      videoId: url.pathname.split(':').at(-1) ?? 'video',
    })),
  });
}

async function createTask(
  harness: HttpHarness,
  remoteAddress: string,
  videoId: string,
): Promise<CreatedTask> {
  return createTaskFrom(harness.app, remoteAddress, videoId);
}

async function createTaskFrom(
  app: HttpHarness['app'],
  remoteAddress: string,
  videoId: string,
): Promise<CreatedTask> {
  const preview = await app.inject({
    method: 'POST',
    payload: { url: `https://weibo.com/tv/show/1034:${videoId}?token=sensitive` },
    remoteAddress,
    url: '/api/previews',
  });
  expect(preview.statusCode).toBe(200);
  const response = await app.inject({
    method: 'POST',
    payload: { previewToken: preview.json().previewToken },
    remoteAddress,
    url: '/api/tasks',
  });
  expect(response.statusCode).toBe(201);
  return createdTaskFromResponse(response);
}

function getTaskFrom(app: HttpHarness['app'], task: CreatedTask, remoteAddress: string) {
  return app.inject({
    headers: { authorization: `Bearer ${task.taskToken}` },
    method: 'GET',
    remoteAddress,
    url: `/api/tasks/${task.taskId}`,
  });
}

async function waitForStatusFrom(
  app: HttpHarness['app'],
  task: CreatedTask,
  remoteAddress: string,
  status: string,
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await getTaskFrom(app, task, remoteAddress);
    if (response.json().status === status) return response;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for task status ${status}`);
}

async function waitForFile(path: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error('Timed out waiting for process pid file');
}

async function waitForDownloadStarts(path: string, count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const log = await readFile(path, 'utf8').catch(() => '');
      expect(log.match(/download:start/g)).toHaveLength(count);
    },
    { timeout: 5_000 },
  );
}

function killProcess(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already stopped by recovery.
  }
}
