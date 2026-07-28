import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Queue, UnrecoverableError, WaitingError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import {
  DOWNLOAD_CANCEL_KEY_PREFIX,
  DOWNLOAD_CANCEL_ACK_KEY_PREFIX,
  DOWNLOAD_MAX_FILE_BYTES,
  type DownloadJobData,
  type DownloadJobProgress,
  type DownloadJobResult,
} from '@ifnet/contracts';
import {
  createRedisDownloadAccountingStore,
  type DownloadAccountingStore,
} from '@ifnet/download-accounting';
import {
  createStoragePressureInspector,
  type StoragePressureInspector,
} from '@ifnet/download-accounting/storage-pressure';

const FILE_RETENTION_MS = 30 * 60 * 1_000;
const DEFAULT_TASK_TIMEOUT_MS = 15 * 60 * 1_000;
const RESOURCE_CHECK_INTERVAL_MS = 50;
const DEFAULT_PRESSURE_CHECK_INTERVAL_MS = 5_000;
const TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface DownloadWorkerOptions {
  accounting?: DownloadAccountingStore;
  downloadsDirectory: string;
  ffmpegPath: string;
  lockDurationMs?: number;
  maxStalledCount?: number;
  pressureCheckIntervalMs?: number;
  queueName: string;
  redis: Redis;
  stalledIntervalMs?: number;
  storagePressure?: StoragePressureInspector;
  taskTimeoutMs?: number;
  ytDlpPath: string;
}

export async function createDownloadWorker(options: DownloadWorkerOptions): Promise<{
  close: () => Promise<void>;
}> {
  const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(options.queueName, {
    connection: options.redis,
  });
  const accounting = options.accounting ?? createRedisDownloadAccountingStore(options.redis);
  const inspectStoragePressure =
    options.storagePressure ?? createStoragePressureInspector(options.downloadsDirectory);
  const initialPressure = await inspectStoragePressure();
  const pressureCheckIntervalMs =
    options.pressureCheckIntervalMs ?? DEFAULT_PRESSURE_CHECK_INTERVAL_MS;
  await queue.setGlobalConcurrency(1);
  const worker = new Worker<DownloadJobData, DownloadJobResult, 'download'>(
    options.queueName,
    async (job, token) => {
      const pressure = await inspectStoragePressure();
      if (pressure.level === 'paused') {
        await job.moveToWait(token);
        await worker.pause(true);
        throw new WaitingError();
      }
      return processDownload(job, { ...options, accounting });
    },
    {
      concurrency: 1,
      connection: options.redis,
      ...(options.lockDurationMs === undefined ? {} : { lockDuration: options.lockDurationMs }),
      ...(options.maxStalledCount === undefined
        ? {}
        : { maxStalledCount: options.maxStalledCount }),
      ...(options.stalledIntervalMs === undefined
        ? {}
        : { stalledInterval: options.stalledIntervalMs }),
      autorun: false,
    },
  );
  worker.on('error', (error) => {
    console.error('download worker error', safeErrorMessage(error));
  });
  worker.on('failed', (job, error) => {
    if (!job) return;
    void (async () => {
      if (error.message === 'TASK_CANCELLED') {
        await options.redis.set(
          `${DOWNLOAD_CANCEL_ACK_KEY_PREFIX}${job.data.taskId}`,
          '1',
          'EX',
          60,
        );
      }
      if ((await job.getState()) === 'failed') {
        await accounting.settleFailed(job.data.taskId);
      }
    })().catch((settlementError: unknown) => {
      console.error('download accounting settlement failed', safeErrorMessage(settlementError));
    });
  });
  await worker.waitUntilReady();
  if (initialPressure.level === 'paused') await worker.pause(true);
  else worker.resume();
  let pressureCheck: Promise<void> | undefined;
  const monitorPressure = (): Promise<void> => {
    if (pressureCheck) return pressureCheck;
    pressureCheck = (async () => {
      const pressure = await inspectStoragePressure();
      const shouldPause = pressure.level === 'paused';
      if (shouldPause && !worker.isPaused()) {
        await worker.pause();
      } else if (!shouldPause && (worker.isPaused() || !worker.isRunning())) {
        worker.resume();
      }
    })().finally(() => {
      pressureCheck = undefined;
    });
    return pressureCheck;
  };
  const pressureTimer = setInterval(
    () =>
      void monitorPressure().catch((error: unknown) => {
        console.error('storage pressure check failed', safeErrorMessage(error));
      }),
    pressureCheckIntervalMs,
  );
  pressureTimer.unref();

  return {
    close: async () => {
      clearInterval(pressureTimer);
      await pressureCheck;
      await worker.close();
      await queue.close();
    },
  };
}

async function processDownload(
  job: Job<DownloadJobData, DownloadJobResult, 'download'>,
  options: DownloadWorkerOptions,
): Promise<DownloadJobResult> {
  if (job.id !== job.data.taskId || !TASK_ID_PATTERN.test(job.data.taskId)) {
    throw new UnrecoverableError('DOWNLOAD_PROCESS_UNAVAILABLE');
  }

  const accounting = options.accounting ?? createRedisDownloadAccountingStore(options.redis);
  const taskDirectory = resolve(options.downloadsDirectory, job.data.taskId);
  const sourcePath = resolve(taskDirectory, 'source.mp4');
  const outputPath = resolve(taskDirectory, 'video.mp4');

  try {
    const deadlineAt = await getRuntimeDeadline(job, options.taskTimeoutMs);
    await accounting.markActive(job.data.taskId);
    if (
      job.data.preview.estimatedBytes !== null &&
      job.data.preview.estimatedBytes > DOWNLOAD_MAX_FILE_BYTES
    ) {
      throw new DownloadFileTooLargeError();
    }
    if (job.data.reusedArtifact) {
      if (
        job.data.reusedArtifact.expiresAt <= Date.now() ||
        !TASK_ID_PATTERN.test(job.data.reusedArtifact.storageTaskId)
      ) {
        throw new StaleReusableArtifactError();
      }
      await stat(
        resolve(options.downloadsDirectory, job.data.reusedArtifact.storageTaskId, 'video.mp4'),
      ).catch(() => {
        throw new StaleReusableArtifactError();
      });
      await accounting.settleCompleted(job.data.taskId, job.data.reusedArtifact);
      return {
        completedAt: Date.now(),
        ...job.data.reusedArtifact,
      };
    }

    await mkdir(taskDirectory, { recursive: false });
    await throwIfCancelled(options.redis, job.data.taskId);
    await updateProgress(job, 'downloading', 0, 0);
    await runProcess(
      options.ytDlpPath,
      [
        '--no-playlist',
        '--no-part',
        '--newline',
        '--progress-template',
        'download:ifnet:%(progress.downloaded_bytes)s:%(progress.total_bytes_estimate)s',
        '--referer',
        job.data.preview.sourceUrl,
        '--output',
        sourcePath,
        '--',
        job.data.preview.mediaUrl,
      ],
      {
        deadlineAt,
        failureKind: 'upstream',
        measureResourceBytes: () => measureDirectoryBytes(taskDirectory),
        maxResourceBytes: DOWNLOAD_MAX_FILE_BYTES,
        onProgress: (downloadedBytes, totalBytes) =>
          updateProgress(
            job,
            'downloading',
            downloadedBytes,
            calculateProgress(downloadedBytes, totalBytes ?? job.data.preview.estimatedBytes),
          ),
        redis: options.redis,
        taskId: job.data.taskId,
      },
    );
    const downloaded = await stat(sourcePath);
    if (downloaded.size >= DOWNLOAD_MAX_FILE_BYTES) throw new DownloadFileTooLargeError();

    await throwIfCancelled(options.redis, job.data.taskId);
    await updateProgress(job, 'merging', downloaded.size, 100);
    await runProcess(
      options.ffmpegPath,
      [
        '-nostdin',
        '-y',
        '-i',
        sourcePath,
        '-map',
        '0',
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        outputPath,
      ],
      {
        deadlineAt,
        failureKind: 'server',
        measureResourceBytes: () => measureFileBytes(outputPath),
        maxResourceBytes: DOWNLOAD_MAX_FILE_BYTES,
        redis: options.redis,
        taskId: job.data.taskId,
      },
    );
    await rm(sourcePath, { force: true });
    const output = await stat(outputPath);
    if (output.size >= DOWNLOAD_MAX_FILE_BYTES) throw new DownloadFileTooLargeError();
    const completedAt = Date.now();
    const result = {
      completedAt,
      expiresAt: completedAt + FILE_RETENTION_MS,
      fileName: createSafeFileName(job.data.preview.title),
      fileSize: output.size,
      storageTaskId: job.data.taskId,
    };
    await accounting.settleCompleted(job.data.taskId, result);
    return result;
  } catch (error) {
    try {
      await rm(taskDirectory, { force: true, recursive: true });
    } catch (cleanupError) {
      logMaintenanceError('download cleanup failed', cleanupError);
      await settleFailed(accounting, job.data.taskId);
      throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
    }
    if (error instanceof TaskCancelledError) {
      await accounting.settleCancelled(job.data.taskId);
      throw new UnrecoverableError('TASK_CANCELLED');
    }
    if (error instanceof DownloadFileTooLargeError) {
      await settleFailed(accounting, job.data.taskId);
      throw new UnrecoverableError('DOWNLOAD_FILE_TOO_LARGE');
    }
    if (error instanceof DownloadTimeoutError) {
      await settleFailed(accounting, job.data.taskId);
      throw new UnrecoverableError('DOWNLOAD_TIMEOUT');
    }
    if (error instanceof ProcessStartError) {
      await settleFailed(accounting, job.data.taskId);
      throw new UnrecoverableError('DOWNLOAD_PROCESS_UNAVAILABLE');
    }
    if (error instanceof StaleReusableArtifactError) {
      await settleFailed(accounting, job.data.taskId);
      throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
    }
    if (error instanceof ServerProcessExitError) {
      await settleFailed(accounting, job.data.taskId);
      throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
    }
    if (!(error instanceof UpstreamProcessExitError)) {
      logMaintenanceError('download processing failed', error);
      await settleFailed(accounting, job.data.taskId);
      throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
    }
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade + 1 >= maxAttempts) {
      await settleFailed(accounting, job.data.taskId);
    }
    throw new Error('DOWNLOAD_UPSTREAM_FAILURE');
  }
}

async function getRuntimeDeadline(
  job: Job<DownloadJobData, DownloadJobResult, 'download'>,
  taskTimeoutMs = DEFAULT_TASK_TIMEOUT_MS,
): Promise<number> {
  if (job.data.runtimeDeadlineAt !== undefined) return job.data.runtimeDeadlineAt;
  const runtimeDeadlineAt = Date.now() + taskTimeoutMs;
  await job.updateData({ ...job.data, runtimeDeadlineAt });
  return runtimeDeadlineAt;
}

async function settleFailed(accounting: DownloadAccountingStore, taskId: string): Promise<void> {
  try {
    await accounting.settleFailed(taskId);
  } catch (error) {
    logMaintenanceError('download accounting settlement failed', error);
    throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
  }
}

async function updateProgress(
  job: Job<DownloadJobData, DownloadJobResult, 'download'>,
  status: DownloadJobProgress['status'],
  downloadedBytes: number,
  progressPercent: number,
): Promise<void> {
  await job.updateProgress({ downloadedBytes, progressPercent, status });
}

interface ProcessOptions {
  deadlineAt: number;
  failureKind: 'server' | 'upstream';
  maxResourceBytes: number;
  measureResourceBytes: () => Promise<number>;
  onProgress?: (downloadedBytes: number, totalBytes: number | null) => Promise<void>;
  redis: Redis;
  taskId: string;
}

class ProcessStartError extends Error {}
class ServerProcessExitError extends Error {}
class UpstreamProcessExitError extends Error {}
class DownloadFileTooLargeError extends Error {}
class DownloadTimeoutError extends Error {}
class ProcessTerminationError extends Error {}
class ResourceMonitorError extends Error {}
class StaleReusableArtifactError extends Error {}
class TaskCancelledError extends Error {}

function runProcess(
  command: string,
  args: readonly string[],
  options: ProcessOptions,
): Promise<void> {
  return new Promise((resolveProcess, rejectProcess) => {
    let checkingLimits = false;
    let stopReason: Error | undefined;
    let termination: Promise<void> | undefined;
    let progressUpdates = Promise.resolve();
    let stdoutBuffer = '';
    const child = spawn(command, args, {
      detached: process.platform !== 'win32',
      shell: false,
      stdio: ['ignore', options.onProgress ? 'pipe' : 'ignore', 'ignore'],
    });
    const stop = (reason: Error): void => {
      if (stopReason) return;
      stopReason = reason;
      termination = terminateProcessGroup(child).catch(() => {
        throw new ProcessTerminationError();
      });
      void termination.catch(() => undefined);
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) {
        const progress = parseProgress(line);
        if (progress && options.onProgress) {
          progressUpdates = progressUpdates.then(() =>
            options.onProgress!(progress.downloadedBytes, progress.totalBytes),
          );
        }
      }
    });

    const limitTimer = setInterval(() => {
      if (checkingLimits || stopReason) return;
      checkingLimits = true;
      void Promise.all([
        isCancelled(options.redis, options.taskId).catch(() => false),
        options.measureResourceBytes().catch(() => {
          stop(new ResourceMonitorError());
          return 0;
        }),
      ])
        .then(([taskCancelled, resourceBytes]) => {
          if (taskCancelled) stop(new TaskCancelledError());
          else if (resourceBytes >= options.maxResourceBytes) {
            stop(new DownloadFileTooLargeError());
          }
        })
        .finally(() => {
          checkingLimits = false;
        });
    }, RESOURCE_CHECK_INTERVAL_MS);
    const timeoutTimer = setTimeout(
      () => stop(new DownloadTimeoutError()),
      Math.max(0, options.deadlineAt - Date.now()),
    );

    const clearGuards = (): void => {
      clearInterval(limitTimer);
      clearTimeout(timeoutTimer);
    };

    child.once('error', () => {
      clearGuards();
      rejectProcess(new ProcessStartError());
    });
    child.once('close', (exitCode) => {
      clearGuards();
      void progressUpdates
        .then(async () => {
          if (stopReason) {
            await termination;
            throw stopReason;
          }
          if (exitCode !== 0) {
            throw options.failureKind === 'upstream'
              ? new UpstreamProcessExitError()
              : new ServerProcessExitError();
          }
        })
        .then(
          () => resolveProcess(),
          (error: unknown) => {
            rejectProcess(error);
            return;
          },
        );
    });
  });
}

async function measureDirectoryBytes(directory: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingPath(error)) return 0;
    throw error;
  }
  const sizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => measureFileBytes(resolve(directory, entry.name))),
  );
  return sizes.reduce((total, size) => total + size, 0);
}

async function measureFileBytes(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (isMissingPath(error)) return 0;
    throw error;
  }
}

function isMissingPath(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

async function throwIfCancelled(redis: Redis, taskId: string): Promise<void> {
  if (await isCancelled(redis, taskId)) throw new TaskCancelledError();
}

async function isCancelled(redis: Redis, taskId: string): Promise<boolean> {
  return (await redis.exists(`${DOWNLOAD_CANCEL_KEY_PREFIX}${taskId}`)) === 1;
}

async function terminateProcessGroup(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    child.kill('SIGTERM');
    return;
  }

  signalProcessGroup(child, 'SIGTERM');
  if (await waitForProcessGroupExit(child.pid, 1_000)) return;

  signalProcessGroup(child, 'SIGKILL');
  if (!(await waitForProcessGroupExit(child.pid, 1_000))) {
    throw new Error('Media process group did not terminate');
  }
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal);
  } catch {
    child.kill(signal);
  }
}

async function waitForProcessGroupExit(
  processGroupId: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processGroupExists(processGroupId)) return true;
    await new Promise((resolveDelay) => {
      const timer = setTimeout(resolveDelay, 25);
      timer.unref();
    });
  }
  return !processGroupExists(processGroupId);
}

function processGroupExists(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ESRCH'
    );
  }
}

function parseProgress(
  line: string,
): { downloadedBytes: number; totalBytes: number | null } | null {
  const match = line.trim().match(/^ifnet:(\d+(?:\.\d+)?):(\d+(?:\.\d+)?|NA)$/);
  if (!match?.[1]) return null;
  const downloadedBytes = Number(match[1]);
  const totalBytes = match[2] && match[2] !== 'NA' ? Number(match[2]) : null;
  if (!Number.isFinite(downloadedBytes) || (totalBytes !== null && !Number.isFinite(totalBytes))) {
    return null;
  }
  return { downloadedBytes, totalBytes };
}

function calculateProgress(downloadedBytes: number, totalBytes: number | null): number {
  if (!totalBytes || totalBytes <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)));
}

function createSafeFileName(title: string): string {
  const normalized = title
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${normalized || 'weibo-video'}.mp4`;
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function logMaintenanceError(event: string, error: unknown): void {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'unknown';
  console.error(event, JSON.stringify({ code, name: safeErrorMessage(error) }));
}
