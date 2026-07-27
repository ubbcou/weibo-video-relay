import { access, chmod, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSuccessfulExternalServices } from './support/external-services.js';
import { createHttpHarness, type HttpHarness } from './support/http-harness.js';
import { createSuccessfulVideoInspection } from './support/video-inspection.js';

const MAX_FILE_BYTES = 500 * 1024 * 1024;
const harnesses: HttpHarness[] = [];
const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { force: true })));
});

describe('download resource limits', () => {
  it('stops the whole process group at 500 MB without relying on progress output', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const descendantMarker = temporaryPath('limit-descendant', '.txt');
    const descendantPidFile = temporaryPath('limit-descendant', '.pid');
    const processLog = temporaryPath('limit-process', '.log');
    const harness = await createHttpHarness({
      externalServices: createUnknownSizeExternalServices(),
      workerEnvironment: {
        FAKE_DESCENDANT_ATTEMPTS: '1',
        FAKE_DESCENDANT_IGNORE_SIGTERM: '1',
        FAKE_DESCENDANT_MARKER: descendantMarker,
        FAKE_DESCENDANT_MARKER_DELAY_MS: '2000',
        FAKE_DESCENDANT_PID_FILE: descendantPidFile,
        FAKE_DOWNLOAD_GROW_INTERVAL_MS: '20',
        FAKE_DOWNLOAD_GROW_STEP_BYTES: String(64 * 1024 * 1024),
        FAKE_DOWNLOAD_GROW_TO_BYTES: String(MAX_FILE_BYTES),
        FAKE_DOWNLOAD_DELAY_MS: '1000',
        FAKE_PARTIAL_ARTIFACTS: '1',
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const task = await createTaskFromPreview(harness, '203.0.113.70');
    const descendantPid = Number(await waitForFile(descendantPidFile));

    try {
      const failed = await waitForStatus(harness, task, '203.0.113.70', 'failed');
      expect(failed.json()).toMatchObject({
        attempt: 1,
        error: {
          code: 'DOWNLOAD_FILE_TOO_LARGE',
          message: '视频文件超过 500 MB，任务已终止。',
        },
      });
      await expect(access(join(harness.downloadsDirectory, task.taskId))).rejects.toThrow();
      expect(() => process.kill(descendantPid, 0)).toThrow();
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      await expect(access(descendantMarker)).rejects.toThrow();
      expect((await readFile(processLog, 'utf8')).match(/download:start/g)).toHaveLength(1);
    } finally {
      killProcess(descendantPid);
    }
  });

  it('times out a silent task, kills descendants, cleans files, and releases the worker', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const descendantMarker = temporaryPath('timeout-descendant', '.txt');
    const descendantPidFile = temporaryPath('timeout-descendant', '.pid');
    const processLog = temporaryPath('timeout-process', '.log');
    const harness = await createHttpHarness({
      externalServices: createUnknownSizeExternalServices(),
      workerEnvironment: {
        FAKE_DESCENDANT_ATTEMPTS: '1',
        FAKE_DESCENDANT_IGNORE_SIGTERM: '1',
        FAKE_DESCENDANT_MARKER: descendantMarker,
        FAKE_DESCENDANT_MARKER_DELAY_MS: '2000',
        FAKE_DESCENDANT_PID_FILE: descendantPidFile,
        FAKE_DOWNLOAD_HANG_ATTEMPTS: '1',
        FAKE_DOWNLOAD_HANG_MS: '2000',
        FAKE_PARTIAL_ARTIFACTS: '1',
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        WORKER_TASK_TIMEOUT_MS: '750',
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const first = await createTaskFromPreview(harness, '203.0.113.71');
    const second = await createTaskFromPreview(harness, '203.0.113.71');
    const descendantPid = Number(await waitForFile(descendantPidFile));

    try {
      const failed = await waitForStatus(harness, first, '203.0.113.71', 'failed');
      expect(failed.json()).toMatchObject({
        attempt: 1,
        error: { code: 'DOWNLOAD_TIMEOUT', message: '下载任务运行超时，已终止。' },
      });
      await expect(access(join(harness.downloadsDirectory, first.taskId))).rejects.toThrow();
      expect(() => process.kill(descendantPid, 0)).toThrow();
      await waitForStatus(harness, second, '203.0.113.71', 'completed');
    } finally {
      killProcess(descendantPid);
    }
  });

  it('classifies abnormal media exits as upstream failures and removes partial output', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const harness = await createHttpHarness({
      externalServices: createUnknownSizeExternalServices(),
      workerEnvironment: {
        FAKE_DOWNLOAD_FAIL: '1',
        FAKE_PARTIAL_ARTIFACTS: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const task = await createTaskFromPreview(harness, '203.0.113.72');
    const failed = await waitForStatus(harness, task, '203.0.113.72', 'failed');

    expect(failed.json()).toMatchObject({
      attempt: 3,
      error: {
        code: 'DOWNLOAD_UPSTREAM_FAILURE',
        message: '上游视频下载失败，请稍后重新创建任务。',
      },
    });
    await expect(access(join(harness.downloadsDirectory, task.taskId))).rejects.toThrow();
  });

  it('shares one timeout budget across automatic retry attempts', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const processLog = temporaryPath('retry-timeout-process', '.log');
    const harness = await createHttpHarness({
      externalServices: createUnknownSizeExternalServices(),
      workerEnvironment: {
        FAKE_DOWNLOAD_FAIL_ATTEMPTS: '1',
        FAKE_DOWNLOAD_FAIL_DELAY_MS: '1050',
        FAKE_PROCESS_LOG: processLog,
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        WORKER_TASK_TIMEOUT_MS: '1200',
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const task = await createTaskFromPreview(harness, '203.0.113.74');
    const failed = await waitForStatus(harness, task, '203.0.113.74', 'failed');

    expect(failed.json()).toMatchObject({
      attempt: 2,
      error: { code: 'DOWNLOAD_TIMEOUT', message: '下载任务运行超时，已终止。' },
    });
    expect((await readFile(processLog, 'utf8')).match(/download:start/g)).toHaveLength(1);
  });

  it('classifies local merge failures as server processing errors', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const harness = await createHttpHarness({
      externalServices: createUnknownSizeExternalServices(),
      workerEnvironment: {
        FAKE_MERGE_FAIL: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const task = await createTaskFromPreview(harness, '203.0.113.75');
    const failed = await waitForStatus(harness, task, '203.0.113.75', 'failed');

    expect(failed.json()).toMatchObject({
      attempt: 1,
      error: {
        code: 'DOWNLOAD_SERVER_ERROR',
        message: '服务器处理文件失败，请稍后重新创建任务。',
      },
    });
    expect(failed.body).not.toContain(harness.downloadsDirectory);
    expect(failed.body).not.toContain('merge-secret');
    await expect(access(join(harness.downloadsDirectory, task.taskId))).rejects.toThrow();
  });

  it('reports cleanup failures as server errors and writes only sanitized maintenance logs', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const harness = await createHttpHarness({
      externalServices: createUnknownSizeExternalServices(),
      workerEnvironment: {
        FAKE_CLEANUP_FAILURE: '1',
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);

    const task = await createTaskFromPreview(harness, '203.0.113.73');
    const taskDirectory = join(harness.downloadsDirectory, task.taskId);
    try {
      const failed = await waitForStatus(harness, task, '203.0.113.73', 'failed');
      expect(failed.json()).toMatchObject({
        attempt: 1,
        error: {
          code: 'DOWNLOAD_SERVER_ERROR',
          message: '服务器处理文件失败，请稍后重新创建任务。',
        },
      });
      await vi.waitFor(() =>
        expect(harness.readWorkerStderr()).toContain('download cleanup failed'),
      );
      expect(harness.readWorkerStderr()).not.toContain(harness.downloadsDirectory);
      expect(harness.readWorkerStderr()).not.toContain('f.video.weibocdn.com');
    } finally {
      await chmod(taskDirectory, 0o700).catch(() => undefined);
    }
  });
});

interface CreatedTask {
  taskId: string;
  taskToken: string;
}

function createUnknownSizeExternalServices() {
  return createSuccessfulExternalServices({
    inspectVideo: vi.fn(async () => {
      const inspection = createSuccessfulVideoInspection();
      return {
        ...inspection,
        formats: inspection.formats.map((format) => ({ ...format, estimatedBytes: null })),
      };
    }),
  });
}

async function createTaskFromPreview(
  harness: HttpHarness,
  remoteAddress: string,
): Promise<CreatedTask> {
  const preview = await harness.app.inject({
    method: 'POST',
    payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
    remoteAddress,
    url: '/api/previews',
  });
  expect(preview.statusCode).toBe(200);
  const created = await harness.app.inject({
    method: 'POST',
    payload: { previewToken: preview.json().previewToken },
    remoteAddress,
    url: '/api/tasks',
  });
  expect(created.statusCode).toBe(201);
  return created.json() as CreatedTask;
}

function getTask(harness: HttpHarness, task: CreatedTask, remoteAddress: string) {
  return harness.app.inject({
    headers: { authorization: `Bearer ${task.taskToken}` },
    method: 'GET',
    remoteAddress,
    url: `/api/tasks/${task.taskId}`,
  });
}

async function waitForStatus(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  status: string,
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await getTask(harness, task, remoteAddress);
    if (response.statusCode === 200 && response.json().status === status) return response;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for task ${task.taskId} to reach ${status}`);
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

function temporaryPath(prefix: string, extension: string): string {
  const path = join(tmpdir(), `ifnet-${prefix}-${Date.now()}-${Math.random()}${extension}`);
  temporaryPaths.push(path);
  return path;
}

function killProcess(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // The expected path already terminated the descendant process group.
  }
}
