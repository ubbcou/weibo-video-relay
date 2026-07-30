import { access, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSuccessfulExternalServices } from './support/external-services.js';
import { createHttpHarness, type HttpHarness } from './support/http-harness.js';
import {
  createdTaskFromResponse,
  getTask,
  waitForStatus,
  waitForTask,
  type CreatedTask,
} from './support/download-tasks.js';
import { createSuccessfulVideoInspection } from './support/video-inspection.js';

const harnesses: HttpHarness[] = [];
const mediaServers: Server[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
  await Promise.all(mediaServers.splice(0).map(closeServer));
});

describe('protected MP4 download', () => {
  it('creates a task only from an untampered, unexpired preview token', async () => {
    let now = Date.UTC(2026, 6, 27, 8);
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({
        now: vi.fn(() => now),
      }),
    });
    harnesses.push(harness);

    const preview = await harness.app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      remoteAddress: '203.0.113.40',
      url: '/api/previews',
    });
    expect(preview.statusCode).toBe(200);
    const previewToken = preview.json().previewToken as string;

    const created = await harness.app.inject({
      method: 'POST',
      payload: {
        mediaUrl: 'https://attacker.example/changed.mp4',
        previewToken,
        selectedFormat: 'attacker-format',
        title: '../attacker-title',
      },
      remoteAddress: '203.0.113.40',
      url: '/api/tasks',
    });

    expect(created.statusCode).toBe(201);
    const createdTask = created.json() as Record<string, unknown>;
    expect(createdTask).toMatchObject({
      status: 'queued',
      taskId: expect.any(String),
    });
    expect(createdTask).not.toHaveProperty('taskToken');
    expect(created.headers['set-cookie']).toContain(
      `__Secure-task_token_${String(createdTask.taskId)}=`,
    );
    expect(created.headers['set-cookie']).toContain('HttpOnly');
    expect(created.headers['set-cookie']).toContain('Secure');
    expect(created.headers['set-cookie']).toContain('SameSite=Strict');
    expect(created.headers['set-cookie']).toContain(
      `Path=/api/tasks/${String(createdTask.taskId)}`,
    );
    expect(created.body).not.toContain('attacker');

    const tokenParts = previewToken.split('.');
    const ciphertext = tokenParts[1] as string;
    tokenParts[1] = `${ciphertext[0] === 'A' ? 'B' : 'A'}${ciphertext.slice(1)}`;
    const tampered = await harness.app.inject({
      method: 'POST',
      payload: { previewToken: tokenParts.join('.') },
      remoteAddress: '203.0.113.40',
      url: '/api/tasks',
    });
    expect(tampered.statusCode).toBe(401);
    expect(tampered.json()).toMatchObject({ error: { code: 'INVALID_PREVIEW_TOKEN' } });

    now += 5 * 60 * 1_000 + 1;
    const expired = await harness.app.inject({
      method: 'POST',
      payload: { previewToken },
      remoteAddress: '203.0.113.40',
      url: '/api/tasks',
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toMatchObject({ error: { code: 'PREVIEW_TOKEN_EXPIRED' } });
  });

  it('isolates multiple task cookies by task path and cookie name', async () => {
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
    });
    harnesses.push(harness);

    const first = await createTask(
      harness,
      await createPreviewToken(
        harness,
        '203.0.113.48',
        'https://weibo.com/tv/show/1034:first-cookie-task',
      ),
      '203.0.113.48',
    );
    const second = await createTask(
      harness,
      await createPreviewToken(
        harness,
        '203.0.113.48',
        'https://weibo.com/tv/show/1034:second-cookie-task',
      ),
      '203.0.113.48',
    );

    expect(first.taskId).not.toBe(second.taskId);
    expect((await getTask(harness, first, '203.0.113.48')).statusCode).toBe(200);

    const crossed = await harness.app.inject({
      headers: { cookie: first.cookie },
      method: 'GET',
      remoteAddress: '203.0.113.48',
      url: `/api/tasks/${second.taskId}`,
    });
    expect(crossed.statusCode).toBe(401);

    const combined = await harness.app.inject({
      headers: { cookie: `${first.cookie}; ${second.cookie}` },
      method: 'GET',
      remoteAddress: '203.0.113.48',
      url: `/api/tasks/${second.taskId}`,
    });
    expect(combined.statusCode).toBe(200);

    const staleCookieWithValidBearer = await harness.app.inject({
      headers: {
        authorization: `Bearer ${second.taskToken}`,
        cookie: second.cookie?.replace(/=.*/, '=stale-cookie-token'),
      },
      method: 'GET',
      remoteAddress: '203.0.113.48',
      url: `/api/tasks/${second.taskId}`,
    });
    expect(staleCookieWithValidBearer.statusCode).toBe(200);
    expect(staleCookieWithValidBearer.headers['set-cookie']).toContain(
      `__Secure-task_token_${second.taskId}=${second.taskToken}`,
    );
  });

  it('runs one real BullMQ task at a time through download, merge, and completion', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const externalServices = createSuccessfulExternalServices({
      inspectVideo: vi.fn(async ({ url }) => ({
        ...createSuccessfulVideoInspection(),
        videoId: url.href.includes('second') ? 'second-video' : 'first-video',
      })),
    });
    const harness = await createHttpHarness({
      externalServices,
      workerEnvironment: {
        FAKE_DOWNLOAD_DELAY_MS: '300',
        FAKE_MERGE_DELAY_MS: '300',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const preview = await harness.app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      remoteAddress: '203.0.113.41',
      url: '/api/previews',
    });
    const previewToken = preview.json().previewToken as string;
    const secondPreview = await harness.app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:second' },
      remoteAddress: '203.0.113.41',
      url: '/api/previews',
    });

    const first = await createTask(harness, previewToken, '203.0.113.41');
    const second = await createTask(
      harness,
      secondPreview.json().previewToken as string,
      '203.0.113.41',
    );
    await waitForStatus(harness, first, '203.0.113.41', 'downloading');
    expect((await getTask(harness, second, '203.0.113.41')).json().status).toBe('queued');
    await waitForStatus(harness, first, '203.0.113.41', 'merging');
    const completed = await waitForStatus(harness, first, '203.0.113.41', 'completed');

    expect(completed.json()).toMatchObject({
      downloadUrl: `/api/tasks/${first.taskId}/download`,
      expiresAt: expect.any(String),
      fileSize: expect.any(Number),
      status: 'completed',
      taskId: first.taskId,
    });
    const outputPath = join(harness.downloadsDirectory, first.taskId, 'video.mp4');
    await access(outputPath);
    expect(await readFile(outputPath, 'utf8')).toBe('fake-downloaded-mp4');
    expect(outputPath).not.toContain('测试视频');

    const unauthenticated = await harness.app.inject({
      method: 'GET',
      remoteAddress: '203.0.113.41',
      url: `/api/tasks/${first.taskId}/download`,
    });
    expect(unauthenticated.statusCode).toBe(401);

    const wrongToken = await harness.app.inject({
      headers: { authorization: 'Bearer invalid-task-token' },
      method: 'GET',
      remoteAddress: '203.0.113.41',
      url: `/api/tasks/${first.taskId}/download`,
    });
    expect(wrongToken.statusCode).toBe(401);

    const wrongIp = await harness.app.inject({
      headers: { cookie: first.cookie },
      method: 'GET',
      remoteAddress: '203.0.113.99',
      url: `/api/tasks/${first.taskId}/download`,
    });
    expect(wrongIp.statusCode).toBe(401);

    const authorized = await harness.app.inject({
      headers: { cookie: first.cookie },
      method: 'GET',
      remoteAddress: '203.0.113.41',
      url: `/api/tasks/${first.taskId}/download`,
    });
    expect(authorized.statusCode).toBe(200);
    expect(authorized.headers).toMatchObject({
      'content-disposition': expect.stringContaining(
        "filename*=UTF-8''%E6%B5%8B%E8%AF%95%E8%A7%86%E9%A2%91.mp4",
      ),
      'content-type': 'video/mp4',
      'x-accel-redirect': `/protected-downloads/${first.taskId}/video.mp4`,
    });
    expect(authorized.body).toBe('');

    const taskCookie = completed.headers['set-cookie'];
    expect(taskCookie).toContain(`Path=/api/tasks/${first.taskId}; Max-Age=1800`);
    expect(taskCookie).toContain('Secure');
    const cookieAuthorized = await harness.app.inject({
      headers: { cookie: String(taskCookie).split(';', 1)[0] },
      method: 'GET',
      remoteAddress: '203.0.113.41',
      url: `/api/tasks/${first.taskId}/download`,
    });
    expect(cookieAuthorized.statusCode).toBe(200);

    const expiredAt = Date.parse(completed.json().expiresAt as string) + 1;
    const expiredApp = await harness.createApi({
      ...externalServices,
      now: vi.fn(() => expiredAt),
    });
    const expired = await expiredApp.inject({
      headers: { cookie: first.cookie },
      method: 'GET',
      remoteAddress: '203.0.113.41',
      url: `/api/tasks/${first.taskId}/download`,
    });
    expect(expired.statusCode).toBe(401);
    await waitForStatus(harness, second, '203.0.113.41', 'completed');
  });

  it('resolves recoverable media processes from PATH', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
      workerEnvironment: {
        FFMPEG_PATH: 'fake-ffmpeg.mjs',
        PATH: `${fixtureDirectory}${delimiter}${process.env.PATH ?? ''}`,
        YT_DLP_PATH: 'fake-yt-dlp.mjs',
      },
    });
    harnesses.push(harness);

    const previewToken = await createPreviewToken(harness, '203.0.113.47');
    const task = await createTask(harness, previewToken, '203.0.113.47');
    const terminal = await waitForTask(
      harness,
      task,
      '203.0.113.47',
      'to reach a terminal state',
      (response) => ['completed', 'failed'].includes(response.json().status),
    );

    expect(terminal.json(), harness.readWorkerStderr()).toMatchObject({
      status: 'completed',
      taskId: task.taskId,
    });
  });

  it('returns a stable safe upstream error when an external media process fails', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
      workerEnvironment: {
        FAKE_DOWNLOAD_FAIL: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const preview = await harness.app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      remoteAddress: '203.0.113.42',
      url: '/api/previews',
    });
    const task = await createTask(harness, preview.json().previewToken as string, '203.0.113.42');

    const failed = await waitForStatus(harness, task, '203.0.113.42', 'failed');
    expect(failed.json()).toEqual({
      attempt: 3,
      canCancel: false,
      error: {
        code: 'DOWNLOAD_UPSTREAM_FAILURE',
        message: '上游视频下载失败，请稍后重新创建任务。',
      },
      maxAttempts: 3,
      status: 'failed',
      taskId: task.taskId,
    });
    expect(failed.body).not.toContain(harness.downloadsDirectory);
    expect(failed.body).not.toContain('f.video.weibocdn.com');
    expect(failed.body).not.toContain('upstream-secret');
  });

  it('generates an MP4 when the media CDN requires the source page as Referer', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const sourceUrl = 'https://weibo.com/tv/show/1034:5054085358092320';
    const mediaUrl = await startRefererProtectedMediaServer(sourceUrl);
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({
        inspectVideo: vi.fn(async () => {
          const inspection = createSuccessfulVideoInspection();
          return {
            ...inspection,
            formats: inspection.formats.map((format) => ({ ...format, mediaUrl })),
          };
        }),
      }),
      workerEnvironment: {
        FAKE_FETCH_MEDIA: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const preview = await harness.app.inject({
      method: 'POST',
      payload: { url: sourceUrl },
      remoteAddress: '203.0.113.43',
      url: '/api/previews',
    });
    const task = await createTask(harness, preview.json().previewToken as string, '203.0.113.43');

    await waitForStatus(harness, task, '203.0.113.43', 'completed');
  });

  it('reports queue position, byte progress, percentage, and the current retry attempt', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const processLog = join(tmpdir(), `ifnet-retry-${Date.now()}.log`);
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices({
        inspectVideo: vi.fn(async ({ url }) => ({
          ...createSuccessfulVideoInspection(),
          videoId: url.href.includes('second') ? 'second-video' : 'first-video',
        })),
      }),
      workerEnvironment: {
        FAKE_DOWNLOAD_DELAY_MS: '400',
        FAKE_DOWNLOAD_FAIL_ATTEMPTS: '2',
        FAKE_PROCESS_LOG: processLog,
        FAKE_PROGRESS: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    try {
      const previewToken = await createPreviewToken(harness, '203.0.113.44');
      const secondPreviewToken = await createPreviewToken(
        harness,
        '203.0.113.44',
        'https://weibo.com/tv/show/1034:second',
      );
      const first = await createTask(harness, previewToken, '203.0.113.44');
      const second = await createTask(harness, secondPreviewToken, '203.0.113.44');

      const queued = await getTask(harness, second, '203.0.113.44');
      expect(queued.json()).toMatchObject({
        attempt: 1,
        canCancel: true,
        maxAttempts: 3,
        queuePosition: 1,
        status: 'queued',
      });

      const retrying = await waitForAttempt(harness, first, '203.0.113.44', 2);
      expect(retrying.json()).toMatchObject({
        attempt: 2,
        maxAttempts: 3,
        queuePosition: 1,
        status: 'queued',
      });

      const progressing = await waitForProgress(harness, first, '203.0.113.44', 50);
      expect(progressing.json()).toMatchObject({
        canCancel: true,
        downloadedBytes: 10,
        progressPercent: 50,
        status: 'downloading',
      });

      const completed = await waitForStatus(harness, first, '203.0.113.44', 'completed');
      expect(completed.json()).toMatchObject({ attempt: 3, canCancel: false, maxAttempts: 3 });
      expect(harness.readWorkerStderr()).toContain('task.retry_scheduled');
      expect((await readFile(processLog, 'utf8')).match(/download:start/g)).toHaveLength(3);
    } finally {
      await rm(processLog, { force: true });
    }
  });

  it('cancels queued and downloading tasks only for their token and source IP', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const descendantMarker = join(tmpdir(), `ifnet-descendant-${Date.now()}.txt`);
    const descendantPidFile = join(tmpdir(), `ifnet-descendant-${Date.now()}.pid`);
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
      workerEnvironment: {
        FAKE_DESCENDANT_MARKER: descendantMarker,
        FAKE_DESCENDANT_MARKER_DELAY_MS: '2000',
        FAKE_DESCENDANT_PID_FILE: descendantPidFile,
        FAKE_DESCENDANT_IGNORE_SIGTERM: '1',
        FAKE_DOWNLOAD_HANG: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const previewToken = await createPreviewToken(harness, '203.0.113.45');
    const active = await createTask(harness, previewToken, '203.0.113.45');
    const queued = await createTask(harness, previewToken, '203.0.113.45');
    await waitForStatus(harness, active, '203.0.113.45', 'downloading');
    const descendantPid = Number(await waitForFile(descendantPidFile));

    expect((await cancelTask(harness, queued, '203.0.113.99')).statusCode).toBe(401);
    expect(
      (
        await cancelTask(
          harness,
          {
            ...queued,
            cookie: queued.cookie?.replace(/=.*/, '=invalid-task-token'),
            taskToken: 'invalid-task-token',
          },
          '203.0.113.45',
        )
      ).statusCode,
    ).toBe(401);

    const queuedCancellation = await cancelTask(harness, queued, '203.0.113.45');
    expect(queuedCancellation.statusCode).toBe(200);
    expect(queuedCancellation.json()).toMatchObject({
      canCancel: false,
      error: { code: 'TASK_CANCELLED', message: '任务已取消。' },
      status: 'cancelled',
      taskId: queued.taskId,
    });
    expectTerminalCookieLifetime(queuedCancellation.headers);
    const restoredCancellation = await getTask(harness, queued, '203.0.113.45');
    expect(restoredCancellation.json().status).toBe('cancelled');
    expectTerminalCookieLifetime(restoredCancellation.headers);

    try {
      const activeCancellationPromise = cancelTask(harness, active, '203.0.113.45');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const cancelling = await getTask(harness, active, '203.0.113.45');
      expect(['downloading', 'cancelled']).toContain(cancelling.json().status);

      const activeCancellation = await activeCancellationPromise;
      expect(activeCancellation.statusCode).toBe(200);
      expect(activeCancellation.json().status).toBe('cancelled');
      await expect(access(join(harness.downloadsDirectory, active.taskId))).rejects.toThrow();
      expect(() => process.kill(descendantPid, 0)).toThrow();
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      await expect(access(descendantMarker)).rejects.toThrow();
    } finally {
      try {
        process.kill(descendantPid, 'SIGKILL');
      } catch {
        // The expected path already terminated the descendant process group.
      }
      await Promise.all([
        rm(descendantMarker, { force: true }),
        rm(descendantPidFile, { force: true }),
      ]);
    }
  });

  it('does not retry a process that cannot start and rejects cancellation after failure', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const harness = await createHttpHarness({
      externalServices: createSuccessfulExternalServices(),
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        PATH: `${fixtureDirectory}${delimiter}${process.env.PATH ?? ''}`,
        YT_DLP_PATH: 'missing-yt-dlp',
      },
    });
    harnesses.push(harness);

    const previewToken = await createPreviewToken(harness, '203.0.113.46');
    const task = await createTask(harness, previewToken, '203.0.113.46');
    const failed = await waitForStatus(harness, task, '203.0.113.46', 'failed');
    expect(failed.json(), harness.readWorkerStderr()).toMatchObject({
      attempt: 1,
      canCancel: false,
      error: {
        code: 'DOWNLOAD_PROCESS_UNAVAILABLE',
        message: '下载服务暂时无法启动，请稍后重试。',
      },
      maxAttempts: 3,
    });
    expectTerminalCookieLifetime(failed.headers);

    const cancellation = await cancelTask(harness, task, '203.0.113.46');
    expect(cancellation.statusCode).toBe(409);
    expect(cancellation.json()).toEqual({
      error: { code: 'TASK_NOT_CANCELLABLE', message: '当前任务状态不允许取消。' },
    });
  });
});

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

function cancelTask(harness: HttpHarness, task: CreatedTask, remoteAddress: string) {
  return harness.app.inject({
    headers: { cookie: task.cookie },
    method: 'DELETE',
    remoteAddress,
    url: `/api/tasks/${task.taskId}`,
  });
}

function expectTerminalCookieLifetime(
  headers: Record<string, number | string | string[] | undefined>,
): void {
  const match = String(headers['set-cookie']).match(/Max-Age=(\d+)/);
  expect(match?.[1]).toBeDefined();
  const maxAge = Number(match?.[1]);
  expect(maxAge).toBeGreaterThan(0);
  expect(maxAge).toBeLessThanOrEqual(24 * 60 * 60);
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

async function waitForAttempt(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  attemptNumber: number,
) {
  return waitForTask(
    harness,
    task,
    remoteAddress,
    `to reach attempt ${attemptNumber}`,
    (response) =>
      response.statusCode === 200 &&
      response.json().status === 'queued' &&
      response.json().attempt === attemptNumber,
  );
}

async function waitForProgress(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  progressPercent: number,
) {
  return waitForTask(
    harness,
    task,
    remoteAddress,
    `to reach progress ${progressPercent}`,
    (response) =>
      response.statusCode === 200 &&
      response.json().status === 'downloading' &&
      response.json().progressPercent === progressPercent,
  );
}

async function waitForFile(path: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function startRefererProtectedMediaServer(requiredReferer: string): Promise<string> {
  const server = createServer((request, response) => {
    if (request.headers.referer !== requiredReferer) {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'video/mp4' }).end('fake-downloaded-mp4');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  mediaServers.push(server);
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/video.mp4`;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
