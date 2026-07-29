import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';

import { Queue, UnrecoverableError, WaitingError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import {
  DOWNLOAD_CANCEL_KEY_PREFIX,
  DOWNLOAD_CANCEL_ACK_KEY_PREFIX,
  DOWNLOAD_MAX_FILE_BYTES,
  DOWNLOAD_MAX_ATTEMPTS,
  DOWNLOAD_PROCESS_KEY_PREFIX,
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
import { noopLogger, type StructuredLogger } from '@ifnet/observability';

const FILE_RETENTION_MS = 30 * 60 * 1_000;
const DEFAULT_TASK_TIMEOUT_MS = 15 * 60 * 1_000;
const RESOURCE_CHECK_INTERVAL_MS = 50;
const DEFAULT_PRESSURE_CHECK_INTERVAL_MS = 5_000;
const PROCESS_RECORD_TTL_SECONDS = 20 * 60;
const PROCESS_RUNNER_READY_TIMEOUT_MS = 2_000;
const PROCESS_TERMINATION_GRACE_MS = 1_000;
const PROCESS_TERMINATION_FORCE_MS = 3_000;
const TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROCESS_RUNNER_SOURCE = `
let started = false;
process.send({ type: 'ready' });
process.once('message', (message) => {
  if (!message || message.type !== 'start' || typeof message.command !== 'string' || !Array.isArray(message.args)) {
    process.exit(126);
    return;
  }
  started = true;
  try {
    process.execve(message.command, [message.command, ...message.args], process.env);
  } catch {
    process.send?.({ type: 'start-error' });
    process.exit(127);
  }
});
process.once('disconnect', () => {
  if (!started) process.exit(1);
});
`;

export interface DownloadWorkerOptions {
  accounting?: DownloadAccountingStore;
  downloadsDirectory: string;
  ffmpegPath: string;
  lockDurationMs?: number;
  maxStalledCount?: number;
  observability?: StructuredLogger;
  pressureCheckIntervalMs?: number;
  processRegistrationDelayMs?: number;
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
  const observability = options.observability ?? noopLogger;
  const inspectStoragePressure =
    options.storagePressure ?? createStoragePressureInspector(options.downloadsDirectory);
  const initialPressure = await inspectStoragePressure();
  const pressureCheckIntervalMs =
    options.pressureCheckIntervalMs ?? DEFAULT_PRESSURE_CHECK_INTERVAL_MS;
  let activeTaskId: string | undefined;
  await queue.setGlobalConcurrency(1);
  const worker = new Worker<DownloadJobData, DownloadJobResult, 'download'>(
    options.queueName,
    async (job, token) => {
      const pressure = await inspectStoragePressure();
      if (pressure.level === 'paused') {
        observability.warn('worker.paused_for_disk', { taskId: job.data.taskId });
        await job.moveToWait(token);
        await worker.pause(true);
        throw new WaitingError();
      }
      activeTaskId = job.data.taskId;
      try {
        const maxAttempts = job.opts.attempts ?? DOWNLOAD_MAX_ATTEMPTS;
        if (combinedAttempt(job) > maxAttempts) {
          await accounting.settleFailed(job.data.taskId);
          throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
        }
        return await processDownload(job, { ...options, accounting, observability });
      } finally {
        if (activeTaskId === job.data.taskId) activeTaskId = undefined;
      }
    },
    {
      concurrency: 1,
      connection: options.redis,
      ...(options.lockDurationMs === undefined ? {} : { lockDuration: options.lockDurationMs }),
      maxStalledCount: options.maxStalledCount ?? DOWNLOAD_MAX_ATTEMPTS - 1,
      ...(options.stalledIntervalMs === undefined
        ? {}
        : { stalledInterval: options.stalledIntervalMs }),
      autorun: false,
    },
  );
  worker.on('error', (error) => {
    observability.error('worker.error', { errorName: safeErrorMessage(error) });
  });
  worker.on('completed', (job) => {
    observability.info('task.completed', { taskId: job.data.taskId });
  });
  worker.on('stalled', (taskId) => {
    void terminateRegisteredProcess(options.redis, taskId)
      .then((terminated) => {
        observability.warn('recovery.worker_stall', { taskId, terminatedProcess: terminated });
      })
      .catch((error: unknown) => {
        observability.error('recovery.process_cleanup_failed', {
          errorName: safeErrorMessage(error),
          taskId,
        });
      });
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
      const state = await job.getState();
      if (state === 'failed') {
        await accounting.settleFailed(job.data.taskId);
      } else {
        observability.warn('task.retry_scheduled', {
          attempt: combinedAttempt(job),
          maxAttempts: job.opts.attempts ?? DOWNLOAD_MAX_ATTEMPTS,
          taskId: job.data.taskId,
        });
      }
      observability.warn('task.failed', {
        errorCode: safeFailureCode(error),
        taskId: job.data.taskId,
      });
    })().catch((settlementError: unknown) => {
      observability.error('task.settlement_failed', {
        errorName: safeErrorMessage(settlementError),
        taskId: job.data.taskId,
      });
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
        observability.error('worker.disk_check_failed', { errorName: safeErrorMessage(error) });
      }),
    pressureCheckIntervalMs,
  );
  pressureTimer.unref();

  return {
    close: async () => {
      clearInterval(pressureTimer);
      await pressureCheck;
      if (activeTaskId) await terminateRegisteredProcess(options.redis, activeTaskId);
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
    const recoveredProcess = await terminateRegisteredProcess(options.redis, job.data.taskId);
    const deadlineAt = await getRuntimeDeadline(job, options.taskTimeoutMs);
    await accounting.markActive(job.data.taskId);
    options.observability?.info('task.active', {
      attempt: combinedAttempt(job),
      stalledCount: job.stalledCounter,
      taskId: job.data.taskId,
    });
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

    const recoveredDirectory = await pathExists(taskDirectory);
    await rm(taskDirectory, { force: true, recursive: true });
    await mkdir(taskDirectory, { recursive: false });
    if (recoveredProcess || recoveredDirectory || job.stalledCounter > 0) {
      options.observability?.warn('recovery.task_restarted', {
        recoveredDirectory,
        recoveredProcess,
        stalledCount: job.stalledCounter,
        taskId: job.data.taskId,
      });
    }
    await throwIfCancelled(options.redis, job.data.taskId);
    await updateProgress(job, 'downloading', 0, 0, options.observability);
    const ytDlpExecutable = await resolveProcessExecutable(options.ytDlpPath);
    await runProcess(
      ytDlpExecutable,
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
            options.observability,
          ),
        redis: options.redis,
        processRegistrationDelayMs: options.processRegistrationDelayMs,
        taskId: job.data.taskId,
      },
    );
    const downloaded = await stat(sourcePath);
    if (downloaded.size >= DOWNLOAD_MAX_FILE_BYTES) throw new DownloadFileTooLargeError();

    await throwIfCancelled(options.redis, job.data.taskId);
    await updateProgress(job, 'merging', downloaded.size, 100, options.observability);
    const ffmpegExecutable = await resolveProcessExecutable(options.ffmpegPath);
    await runProcess(
      ffmpegExecutable,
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
        processRegistrationDelayMs: options.processRegistrationDelayMs,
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
      logMaintenanceError(options.observability, 'task.cleanup_failed', cleanupError);
      await settleFailed(accounting, job.data.taskId, options.observability);
      throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
    }
    if (error instanceof TaskCancelledError) {
      await accounting.settleCancelled(job.data.taskId);
      throw new UnrecoverableError('TASK_CANCELLED');
    }
    if (error instanceof DownloadFileTooLargeError) {
      await settleFailed(accounting, job.data.taskId, options.observability);
      throw new UnrecoverableError('DOWNLOAD_FILE_TOO_LARGE');
    }
    if (error instanceof DownloadTimeoutError) {
      await settleFailed(accounting, job.data.taskId, options.observability);
      throw new UnrecoverableError('DOWNLOAD_TIMEOUT');
    }
    if (error instanceof ProcessStartError) {
      await settleFailed(accounting, job.data.taskId, options.observability);
      throw new UnrecoverableError('DOWNLOAD_PROCESS_UNAVAILABLE');
    }
    if (error instanceof StaleReusableArtifactError) {
      await settleFailed(accounting, job.data.taskId, options.observability);
      throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
    }
    if (error instanceof ServerProcessExitError) {
      await settleFailed(accounting, job.data.taskId, options.observability);
      throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
    }
    if (!(error instanceof UpstreamProcessExitError)) {
      logMaintenanceError(options.observability, 'task.processing_failed', error);
      await settleFailed(accounting, job.data.taskId, options.observability);
      throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
    }
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade + 1 >= maxAttempts) {
      await settleFailed(accounting, job.data.taskId, options.observability);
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

async function settleFailed(
  accounting: DownloadAccountingStore,
  taskId: string,
  observability: StructuredLogger = noopLogger,
): Promise<void> {
  try {
    await accounting.settleFailed(taskId);
  } catch (error) {
    logMaintenanceError(observability, 'task.settlement_failed', error);
    throw new UnrecoverableError('DOWNLOAD_SERVER_ERROR');
  }
}

async function updateProgress(
  job: Job<DownloadJobData, DownloadJobResult, 'download'>,
  status: DownloadJobProgress['status'],
  downloadedBytes: number,
  progressPercent: number,
  observability: StructuredLogger = noopLogger,
): Promise<void> {
  const previous = job.progress as Partial<DownloadJobProgress>;
  await job.updateProgress({ downloadedBytes, progressPercent, status });
  if (previous.status !== status) {
    observability.info('task.status_changed', { status, taskId: job.data.taskId });
  }
}

interface ProcessOptions {
  deadlineAt: number;
  failureKind: 'server' | 'upstream';
  maxResourceBytes: number;
  measureResourceBytes: () => Promise<number>;
  onProgress?: (downloadedBytes: number, totalBytes: number | null) => Promise<void>;
  processRegistrationDelayMs?: number;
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
    const child = spawn(
      process.execPath,
      ['--input-type=commonjs', '-e', PROCESS_RUNNER_SOURCE, options.taskId],
      {
        detached: process.platform !== 'win32',
        shell: false,
        stdio: ['ignore', options.onProgress ? 'pipe' : 'ignore', 'ignore', 'ipc'],
      },
    );
    let runnerStartFailed = false;
    child.on('message', (message) => {
      if (isRunnerMessage(message, 'start-error')) runnerStartFailed = true;
    });
    let registered = false;
    const processRecord = JSON.stringify({ pid: child.pid, taskId: options.taskId });
    const registration = child.pid
      ? waitForRunnerReady(child)
          .then(async () => {
            if (options.processRegistrationDelayMs) {
              await new Promise((resolve) =>
                setTimeout(resolve, options.processRegistrationDelayMs),
              );
            }
            await options.redis.set(
              processKey(options.taskId),
              processRecord,
              'EX',
              PROCESS_RECORD_TTL_SECONDS,
            );
            registered = true;
          })
          .then(() => startRegisteredProcess(child, command, args))
      : Promise.reject(new ProcessStartError());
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
      if (stdoutBuffer.length > 8_192) stdoutBuffer = stdoutBuffer.slice(-8_192);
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

    void registration.catch(() => stop(new ResourceMonitorError()));
    child.once('error', () => {
      clearGuards();
      rejectProcess(new ProcessStartError());
    });
    child.once('close', (exitCode) => {
      clearGuards();
      void progressUpdates
        .then(async () => {
          await registration.catch((error: unknown) => {
            if (!stopReason) throw error;
          });
          if (registered) {
            await clearRegisteredProcess(options.redis, options.taskId, processRecord);
          }
          if (stopReason) {
            await termination;
            throw stopReason;
          }
          if (runnerStartFailed) throw new ProcessStartError();
          if (exitCode === null || exitCode === 126 || exitCode === 127) {
            throw new ProcessStartError();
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

async function resolveProcessExecutable(command: string): Promise<string> {
  const hasPathSeparator = command.includes('/') || command.includes('\\');
  const candidates = hasPathSeparator
    ? [resolve(command)]
    : (process.env.PATH ?? '')
        .split(delimiter)
        .map((directory) => resolve(directory || '.', command));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep searching the trusted service PATH.
    }
  }
  throw new ProcessStartError();
}

function combinedAttempt(job: Pick<Job, 'attemptsMade' | 'stalledCounter'>): number {
  return job.attemptsMade + job.stalledCounter + 1;
}

function isRunnerMessage(message: unknown, type: string): boolean {
  return (
    typeof message === 'object' && message !== null && 'type' in message && message.type === type
  );
}

function waitForRunnerReady(child: ChildProcess): Promise<void> {
  return new Promise((resolveReady, rejectReady) => {
    const timeout = setTimeout(
      () => finish(new ProcessStartError()),
      PROCESS_RUNNER_READY_TIMEOUT_MS,
    );
    const onError = () => finish(new ProcessStartError());
    const onExit = () => finish(new ProcessStartError());
    const onMessage = (message: unknown) => {
      if (isRunnerMessage(message, 'ready')) finish();
    };
    const finish = (error?: Error): void => {
      clearTimeout(timeout);
      child.off('error', onError);
      child.off('exit', onExit);
      child.off('message', onMessage);
      if (error) rejectReady(error);
      else resolveReady();
    };
    child.once('error', onError);
    child.once('exit', onExit);
    child.on('message', onMessage);
  });
}

function startRegisteredProcess(
  child: ChildProcess,
  command: string,
  args: readonly string[],
): Promise<void> {
  return new Promise((resolveStart, rejectStart) => {
    if (!child.connected) {
      rejectStart(new ProcessStartError());
      return;
    }
    child.send({ args: [...args], command, type: 'start' }, (error) => {
      if (error) rejectStart(new ProcessStartError());
      else resolveStart();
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

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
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
  const exitedGracefully = await waitForChildExit(child, PROCESS_TERMINATION_GRACE_MS);
  // Always signal the group: the media process may have exited while a descendant ignored SIGTERM.
  signalProcessGroup(child, 'SIGKILL');
  if (!exitedGracefully && !(await waitForChildExit(child, PROCESS_TERMINATION_FORCE_MS))) {
    throw new Error('Media process group did not terminate');
  }
}

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolveExit) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.off('exit', onExit);
      resolveExit(exited);
    };
    const onExit = () => finish(true);
    const timeout = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
    if (child.exitCode !== null || child.signalCode !== null) finish(true);
  });
}

async function terminateRegisteredProcess(redis: Redis, taskId: string): Promise<boolean> {
  const key = processKey(taskId);
  const raw = await redis.get(key);
  if (!raw) return false;
  let pid: number;
  try {
    const record = JSON.parse(raw) as { pid?: unknown; taskId?: unknown };
    pid = Number(record.pid);
    if (record.taskId !== taskId || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
      await redis.del(key);
      return false;
    }
    if (!(await isRegisteredTaskProcess(pid, taskId))) {
      await redis.del(key);
      return false;
    }
  } catch {
    await redis.del(key);
    return false;
  }

  if (process.platform === 'win32') {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // The process already exited before recovery.
    }
  } else {
    signalProcessGroupId(pid, 'SIGTERM');
    if (!(await waitForProcessGroupExit(pid, PROCESS_TERMINATION_GRACE_MS))) {
      signalProcessGroupId(pid, 'SIGKILL');
      if (!(await waitForProcessGroupExit(pid, PROCESS_TERMINATION_FORCE_MS))) {
        throw new Error('Recovered media process group did not terminate');
      }
    }
  }
  await clearRegisteredProcess(redis, taskId, raw);
  return true;
}

async function isRegisteredTaskProcess(pid: number, taskId: string): Promise<boolean> {
  if (process.platform !== 'linux') return true;
  try {
    const commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    return commandLine.includes(taskId);
  } catch {
    return false;
  }
}

async function clearRegisteredProcess(
  redis: Redis,
  taskId: string,
  expectedRecord: string,
): Promise<void> {
  await redis.eval(
    "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
    1,
    processKey(taskId),
    expectedRecord,
  );
}

function processKey(taskId: string): string {
  return `${DOWNLOAD_PROCESS_KEY_PREFIX}${taskId}`;
}

function signalProcessGroupId(processGroupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroupId, signal);
  } catch {
    try {
      process.kill(processGroupId, signal);
    } catch {
      // The process group already exited.
    }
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

function safeFailureCode(error: unknown): string {
  if (!(error instanceof Error)) return 'DOWNLOAD_SERVER_ERROR';
  return /^(DOWNLOAD_[A-Z_]+|TASK_CANCELLED)$/.test(error.message)
    ? error.message
    : 'DOWNLOAD_SERVER_ERROR';
}

function logMaintenanceError(
  observability: StructuredLogger = noopLogger,
  event: string,
  error: unknown,
): void {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'unknown';
  observability.error(event, { errorCode: code, errorName: safeErrorMessage(error) });
}
