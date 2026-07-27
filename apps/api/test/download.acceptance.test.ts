import { access, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHttpHarness, type HttpHarness } from './support/http-harness.js';
import { createSuccessfulVideoInspection } from './support/video-inspection.js';

const harnesses: HttpHarness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

describe('protected MP4 download', () => {
  it('creates a task only from an untampered, unexpired preview token', async () => {
    let now = Date.UTC(2026, 6, 27, 8);
    const harness = await createHttpHarness({
      externalServices: {
        inspectVideo: vi.fn(async () => createSuccessfulVideoInspection()),
        now: vi.fn(() => now),
        requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
        resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
        runDownload: vi.fn(async () => ({ exitCode: 0 })),
        runMerge: vi.fn(async () => ({ exitCode: 0 })),
      },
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
    expect(created.json()).toMatchObject({
      status: 'queued',
      taskId: expect.any(String),
      taskToken: expect.any(String),
    });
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

  it('runs one real BullMQ task at a time through download, merge, and completion', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const externalServices = {
      inspectVideo: vi.fn(async () => createSuccessfulVideoInspection()),
      now: vi.fn(() => Date.now()),
      requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
      resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
      runDownload: vi.fn(async () => ({ exitCode: 0 })),
      runMerge: vi.fn(async () => ({ exitCode: 0 })),
    };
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

    const first = await createTask(harness, previewToken, '203.0.113.41');
    const second = await createTask(harness, previewToken, '203.0.113.41');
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
      headers: { authorization: `Bearer ${first.taskToken}` },
      method: 'GET',
      remoteAddress: '203.0.113.99',
      url: `/api/tasks/${first.taskId}/download`,
    });
    expect(wrongIp.statusCode).toBe(401);

    const authorized = await harness.app.inject({
      headers: { authorization: `Bearer ${first.taskToken}` },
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
    expect(taskCookie).toContain(`Path=/api/tasks/${first.taskId}/download; Max-Age=1800`);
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
      headers: { authorization: `Bearer ${first.taskToken}` },
      method: 'GET',
      remoteAddress: '203.0.113.41',
      url: `/api/tasks/${first.taskId}/download`,
    });
    expect(expired.statusCode).toBe(401);
    await waitForStatus(harness, second, '203.0.113.41', 'completed');
  });

  it('returns a stable safe error when an external media process fails', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const harness = await createHttpHarness({
      externalServices: {
        inspectVideo: vi.fn(async () => createSuccessfulVideoInspection()),
        now: vi.fn(() => Date.now()),
        requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
        resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
        runDownload: vi.fn(async () => ({ exitCode: 0 })),
        runMerge: vi.fn(async () => ({ exitCode: 0 })),
      },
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
      error: { code: 'DOWNLOAD_FAILED', message: '视频生成失败，请稍后重新创建任务。' },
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
    const harness = await createHttpHarness({
      externalServices: {
        inspectVideo: vi.fn(async () => createSuccessfulVideoInspection()),
        now: vi.fn(() => Date.now()),
        requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
        resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
        runDownload: vi.fn(async () => ({ exitCode: 0 })),
        runMerge: vi.fn(async () => ({ exitCode: 0 })),
      },
      workerEnvironment: {
        FAKE_REQUIRED_REFERER: sourceUrl,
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

    const terminal = await waitForTerminalStatus(harness, task, '203.0.113.43');
    expect(terminal.json().status).toBe('completed');
  });

  it('reports queue position, byte progress, percentage, and the current retry attempt', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const processLog = join(tmpdir(), `ifnet-retry-${Date.now()}.log`);
    const harness = await createHttpHarness({
      externalServices: createExternalServices(),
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
      const first = await createTask(harness, previewToken, '203.0.113.44');
      const second = await createTask(harness, previewToken, '203.0.113.44');

      const queued = await getTask(harness, second, '203.0.113.44');
      expect(queued.json()).toMatchObject({
        attempt: 1,
        canCancel: true,
        maxAttempts: 3,
        queuePosition: 1,
        status: 'queued',
      });

      const retrying = await waitForAttempt(harness, first, '203.0.113.44', 2);
      expect(retrying.json()).toMatchObject({ attempt: 2, maxAttempts: 3 });

      const progressing = await waitForProgress(harness, first, '203.0.113.44', 50);
      expect(progressing.json()).toMatchObject({
        canCancel: true,
        downloadedBytes: 10,
        progressPercent: 50,
        status: 'downloading',
      });

      const completed = await waitForStatus(harness, first, '203.0.113.44', 'completed');
      expect(completed.json()).toMatchObject({ attempt: 3, canCancel: false, maxAttempts: 3 });
      expect((await readFile(processLog, 'utf8')).match(/download:start/g)).toHaveLength(3);
    } finally {
      await rm(processLog, { force: true });
    }
  });

  it('cancels queued and downloading tasks only for their token and source IP', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const descendantMarker = join(tmpdir(), `ifnet-descendant-${Date.now()}.txt`);
    const harness = await createHttpHarness({
      externalServices: createExternalServices(),
      workerEnvironment: {
        FAKE_DESCENDANT_MARKER: descendantMarker,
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

    expect((await cancelTask(harness, queued, '203.0.113.99')).statusCode).toBe(401);
    expect(
      (await cancelTask(harness, { ...queued, taskToken: 'invalid-task-token' }, '203.0.113.45'))
        .statusCode,
    ).toBe(401);

    const queuedCancellation = await cancelTask(harness, queued, '203.0.113.45');
    expect(queuedCancellation.statusCode).toBe(200);
    expect(queuedCancellation.json()).toMatchObject({
      canCancel: false,
      error: { code: 'TASK_CANCELLED', message: '任务已取消。' },
      status: 'cancelled',
      taskId: queued.taskId,
    });
    expect((await getTask(harness, queued, '203.0.113.45')).json().status).toBe('cancelled');

    const activeCancellation = await cancelTask(harness, active, '203.0.113.45');
    expect(activeCancellation.statusCode).toBe(200);
    expect(activeCancellation.json().status).toBe('cancelled');
    await waitForPathAbsent(join(harness.downloadsDirectory, active.taskId));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await expect(access(descendantMarker)).rejects.toThrow();
    await rm(descendantMarker, { force: true });
  });

  it('does not retry a process that cannot start and rejects cancellation after failure', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const harness = await createHttpHarness({
      externalServices: createExternalServices(),
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'missing-yt-dlp'),
      },
    });
    harnesses.push(harness);

    const previewToken = await createPreviewToken(harness, '203.0.113.46');
    const task = await createTask(harness, previewToken, '203.0.113.46');
    const failed = await waitForStatus(harness, task, '203.0.113.46', 'failed');
    expect(failed.json()).toMatchObject({
      attempt: 1,
      canCancel: false,
      error: {
        code: 'DOWNLOAD_PROCESS_UNAVAILABLE',
        message: '下载服务暂时无法启动，请稍后重试。',
      },
      maxAttempts: 3,
    });

    const cancellation = await cancelTask(harness, task, '203.0.113.46');
    expect(cancellation.statusCode).toBe(409);
    expect(cancellation.json()).toEqual({
      error: { code: 'TASK_NOT_CANCELLABLE', message: '当前任务状态不允许取消。' },
    });
  });
});

interface CreatedTask {
  taskId: string;
  taskToken: string;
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
  return response.json() as CreatedTask;
}

function getTask(harness: HttpHarness, task: CreatedTask, remoteAddress: string) {
  return harness.app.inject({
    headers: { authorization: `Bearer ${task.taskToken}` },
    method: 'GET',
    remoteAddress,
    url: `/api/tasks/${task.taskId}`,
  });
}

function cancelTask(harness: HttpHarness, task: CreatedTask, remoteAddress: string) {
  return harness.app.inject({
    headers: { authorization: `Bearer ${task.taskToken}` },
    method: 'DELETE',
    remoteAddress,
    url: `/api/tasks/${task.taskId}`,
  });
}

async function createPreviewToken(harness: HttpHarness, remoteAddress: string): Promise<string> {
  const preview = await harness.app.inject({
    method: 'POST',
    payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
    remoteAddress,
    url: '/api/previews',
  });
  expect(preview.statusCode).toBe(200);
  return preview.json().previewToken as string;
}

function createExternalServices() {
  return {
    inspectVideo: vi.fn(async () => createSuccessfulVideoInspection()),
    now: vi.fn(() => Date.now()),
    requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
    resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
    runDownload: vi.fn(async () => ({ exitCode: 0 })),
    runMerge: vi.fn(async () => ({ exitCode: 0 })),
  };
}

async function waitForStatus(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  status: string,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await getTask(harness, task, remoteAddress);
    if (response.statusCode === 200 && response.json().status === status) return response;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for task ${task.taskId} to reach ${status}`);
}

async function waitForTerminalStatus(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await getTask(harness, task, remoteAddress);
    if (response.statusCode === 200 && ['completed', 'failed'].includes(response.json().status)) {
      return response;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for task ${task.taskId} to finish`);
}

async function waitForAttempt(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  attemptNumber: number,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await getTask(harness, task, remoteAddress);
    if (response.statusCode === 200 && response.json().attempt === attemptNumber) return response;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for task ${task.taskId} attempt ${attemptNumber}`);
}

async function waitForProgress(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  progressPercent: number,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await getTask(harness, task, remoteAddress);
    if (
      response.statusCode === 200 &&
      response.json().status === 'downloading' &&
      response.json().progressPercent === progressPercent
    ) {
      return response;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for task ${task.taskId} progress ${progressPercent}`);
}

async function waitForPathAbsent(path: string): Promise<void> {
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
