import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { Queue, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import {
  DOWNLOAD_QUEUE_NAME,
  DOWNLOAD_CANCEL_ACK_KEY_PREFIX,
  DOWNLOAD_CANCEL_KEY_PREFIX,
  DOWNLOAD_MAX_ATTEMPTS,
  DOWNLOAD_OWNER_CANCEL_KEY_PREFIX,
  type CreateDownloadTaskResponse,
  type DownloadJobData,
  type DownloadJobProgress,
  type DownloadJobResult,
  type DownloadTaskResponse,
} from '@ifnet/contracts';
import {
  DOWNLOAD_ADMISSION_LEASE_MS,
  DOWNLOAD_UNKNOWN_SIZE_RESERVATION,
  createRedisDownloadAccountingStore,
  type AdmissionDecision,
  type DownloadAccountingStore,
  type DownloadQuota,
  type DownloadRateLimits,
  type ReusableArtifact,
} from '@ifnet/download-accounting';
import {
  createStoragePressureInspector,
  type StoragePressureInspector,
  type StoragePressureSnapshot,
} from '@ifnet/download-accounting/storage-pressure';
import { noopLogger, type StructuredLogger } from '@ifnet/observability';

import type { PreviewTokenPayload } from '../preview/preview-token.js';
import {
  DOWNLOAD_TASK_RECORD_TTL_SECONDS,
  expiredTaskAuthorizationMatches,
  readExpiredTask,
} from './expired-task-store.js';
import {
  artifactFileExists,
  artifactFromJob,
  hasExpiredMarker,
  reconcileDownloadFiles,
  type DownloadQueue,
} from './file-lifecycle.js';
import {
  compactExpiredReusedTask,
  deleteReusedTask,
  readReusedTask,
  saveReusedTask,
  type ReusedTaskRecord,
} from './reused-task-store.js';
import {
  cancelledSnapshotFromJob,
  createCancelledSnapshot,
  createExpiredSnapshot,
  createJobSnapshot,
  createReusedTaskSnapshot,
  getAttempt,
  getFinishedAttempt,
  resolveReusedArtifact,
} from './task-snapshot.js';
import {
  createTaskAuthorization,
  parseStoredTaskAuthorization,
  readTaskOwnerSubject,
  taskAuthorizationMatches,
  timingSafeDigestEqual,
  type PresentedTaskAuthorization,
  type StoredTaskAuthorization,
} from './task-authorization.js';

export type CreatedDownloadTask = CreateDownloadTaskResponse & { taskToken: string };

export type DownloadTaskSnapshot = DownloadTaskResponse;

export interface AuthorizedDownload {
  expiresAt: number;
  fileName: string;
  internalPath: string;
}

interface TaskAuthorizationInput {
  now: number;
  ownerSubject: string;
  taskId: string;
  taskToken: string;
}

export interface DownloadTaskService {
  authorizeDownload: (input: TaskAuthorizationInput) => Promise<AuthorizedDownload | null>;
  close: () => Promise<void>;
  cancelTask: (
    input: TaskAuthorizationInput,
  ) => Promise<DownloadTaskSnapshot | 'cancellation-pending' | 'not-cancellable' | null>;
  createTask: (input: {
    now: number;
    ownerSubject: string;
    preview: PreviewTokenPayload;
    rateLimits?: DownloadRateLimits;
    usageSubject: string;
  }) => Promise<CreatedDownloadTask>;
  getQuota: (input: {
    now: number;
    rateLimits?: DownloadRateLimits;
    usageSubject: string;
  }) => Promise<DownloadQuota>;
  getTask: (input: TaskAuthorizationInput) => Promise<DownloadTaskSnapshot | null>;
  start: () => Promise<void>;
}

export class DownloadAdmissionError extends Error {
  constructor(public readonly decision: Extract<AdmissionDecision, { allowed: false }>) {
    super(`Download admission rejected: ${decision.limit}`);
  }
}

const DEFAULT_FILE_CLEANUP_INTERVAL_MS = 5 * 60 * 1_000;
const DEFAULT_PRESSURE_CHECK_INTERVAL_MS = 5_000;

export interface DownloadTaskServiceOptions {
  accounting?: DownloadAccountingStore;
  cleanupIntervalMs?: number;
  downloadsDirectory?: string;
  now?: () => number;
  observability?: StructuredLogger;
  pressureCheckIntervalMs?: number;
  queueName?: string;
  storagePressure?: StoragePressureInspector;
}

export function createBullDownloadTaskService(
  redis: Redis,
  options: DownloadTaskServiceOptions = {},
): DownloadTaskService {
  const queueName = options.queueName ?? DOWNLOAD_QUEUE_NAME;
  const accounting = options.accounting ?? createRedisDownloadAccountingStore(redis);
  const now = options.now ?? Date.now;
  const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(queueName, {
    connection: redis,
  });
  const observability = options.observability ?? noopLogger;
  let reconciliationTimer: ReturnType<typeof setInterval> | undefined;
  let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  let pressureTimer: ReturnType<typeof setInterval> | undefined;
  let reconciliation: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  const inspectStoragePressure =
    options.storagePressure ??
    (options.downloadsDirectory
      ? createStoragePressureInspector(options.downloadsDirectory, now)
      : undefined);

  const reconcileExpiredAdmissions = (): Promise<void> => {
    if (reconciliation) return reconciliation;
    reconciliation = (async () => {
      const taskIds = await accounting.getExpiredAdmissions(Date.now(), 100);
      await Promise.all(
        taskIds.map(async (taskId) => {
          const job = await queue.getJob(taskId);
          if (job) await accounting.commitAdmission(taskId);
          else await accounting.rollbackAdmission(taskId);
        }),
      );
    })().finally(() => {
      reconciliation = undefined;
    });
    return reconciliation;
  };

  const reconcileFiles = (): Promise<void> => {
    if (!options.downloadsDirectory || cleanup) return cleanup ?? Promise.resolve();
    cleanup = reconcileDownloadFiles({
      accounting,
      downloadsDirectory: options.downloadsDirectory,
      now: now(),
      onEvent: (event, fields) => observability.info(event, fields),
      queue,
      redis,
    }).finally(() => {
      cleanup = undefined;
    });
    return cleanup;
  };

  const reconcileRecoveredState = async (): Promise<void> => {
    const taskIds = await accounting.getRecoveryTaskIds();
    let recovered = 0;
    for (const taskId of taskIds) {
      const [accountingState, job] = await Promise.all([
        accounting.getTaskState(taskId),
        queue.getJob(taskId),
      ]);
      if (!job) {
        if (accountingState === 'pending') continue;
        if (accountingState === 'active' || accountingState === 'queued') {
          await accounting.settleFailed(taskId);
        } else {
          await accounting.releaseStorage(taskId);
        }
        observability.warn('recovery.missing_queue_job', { accountingState, taskId });
        recovered += 1;
        continue;
      }

      const state = await job.getState();
      if (state === 'completed' && job.returnvalue) {
        const artifact = artifactFromJob(job)!;
        if (await artifactFileExists(options.downloadsDirectory, artifact)) {
          await accounting.settleCompleted(taskId, artifact);
        } else {
          await accounting.releaseStorage(taskId);
        }
      } else if (state === 'failed') {
        await accounting.settleFailed(taskId);
      } else {
        await accounting.commitAdmission(taskId);
      }
      recovered += 1;
    }
    observability.info('recovery.accounting_reconciled', {
      recoveredTasks: recovered,
      trackedTasks: taskIds.length,
    });
  };

  return {
    authorizeDownload: async (input) => {
      const reusedTask = await getAuthorizedReusedTask(redis, input);
      if (reusedTask) {
        const artifact = await resolveReusedArtifact(queue, reusedTask);
        if (
          !artifact ||
          artifact.expiresAt <= input.now ||
          (await hasExpiredMarker(redis, reusedTask.sourceTaskId)) ||
          !(await artifactFileExists(options.downloadsDirectory, artifact))
        ) {
          return null;
        }
        return createAuthorizedDownload(artifact);
      }
      const job = await getAuthorizedJob(queue, input);
      if (!job) return null;
      if (await getAuthorizedOwnerCancellation(redis, input)) return null;
      const state = await job.getState();
      if (state !== 'completed' || !job.returnvalue) {
        return null;
      }
      const artifact = artifactFromJob(job)!;
      if (
        artifact.expiresAt <= input.now ||
        (await hasExpiredMarker(redis, input.taskId)) ||
        !(await artifactFileExists(options.downloadsDirectory, artifact))
      ) {
        return null;
      }
      return createAuthorizedDownload(artifact);
    },
    close: async () => {
      if (reconciliationTimer) clearInterval(reconciliationTimer);
      if (cleanupTimer) clearInterval(cleanupTimer);
      if (pressureTimer) clearInterval(pressureTimer);
      await Promise.all([reconciliation, cleanup]);
      await queue.close();
    },
    cancelTask: async (input) => {
      const reusedTask = await getAuthorizedReusedTask(redis, input);
      if (reusedTask) {
        if (reusedTask.cancelled) return 'not-cancellable';
        const snapshot = await createReusedTaskSnapshot({
          downloadsDirectory: options.downloadsDirectory,
          now: input.now,
          queue,
          redis,
          task: reusedTask,
        });
        if (!snapshot.canCancel) return 'not-cancellable';
        reusedTask.cancelled = true;
        await saveReusedTask(redis, reusedTask);
        await accounting.releaseReuseFollower(reusedTask.sourceTaskId, reusedTask.taskId);
        return createCancelledSnapshot({
          attempt: snapshot.attempt,
          maxAttempts: snapshot.maxAttempts,
          taskId: reusedTask.taskId,
        });
      }
      const job = await getAuthorizedJob(queue, input);
      if (!job) {
        return (await getAuthorizedCancellation(redis, input)) ||
          (await getAuthorizedOwnerCancellation(redis, input))
          ? 'not-cancellable'
          : null;
      }

      const state = await job.getState();
      const progress = job.progress as Partial<DownloadJobProgress>;
      if (state !== 'waiting' && state !== 'delayed' && state !== 'active') {
        return 'not-cancellable';
      }
      if (state === 'active' && progress.status === 'merging') {
        return 'not-cancellable';
      }

      const cancellation = createCancellationRecord(job.data, job.attemptsMade);
      const hasFollowers = await accounting.prepareSourceCancellation(
        `${job.data.preview.videoId}:${job.data.preview.formatId}`,
        input.taskId,
      );
      if (hasFollowers) {
        await redis.set(
          ownerCancellationKey(input.taskId),
          JSON.stringify(cancellation),
          'EX',
          24 * 60 * 60,
        );
        return createCancelledSnapshot({
          attempt: getAttempt(job.attemptsMade, job.opts.attempts ?? DOWNLOAD_MAX_ATTEMPTS),
          maxAttempts: job.opts.attempts ?? DOWNLOAD_MAX_ATTEMPTS,
          taskId: input.taskId,
        });
      }
      await redis.set(
        cancellationKey(input.taskId),
        JSON.stringify(cancellation),
        'EX',
        24 * 60 * 60,
      );
      if (state !== 'active') {
        try {
          await job.remove();
          await acknowledgeCancellation(redis, input.taskId);
          await accounting.settleCancelled(input.taskId);
        } catch {
          const currentState = await job.getState();
          if (currentState !== 'active') {
            await redis.del(cancellationKey(input.taskId));
            return 'not-cancellable';
          }
          if (!(await waitForCancellationAck(redis, input.taskId))) {
            return 'cancellation-pending';
          }
        }
      } else if (!(await waitForCancellationAck(redis, input.taskId))) {
        return 'cancellation-pending';
      }
      return cancelledSnapshotFromJob(job);
    },
    createTask: async ({ now, ownerSubject, preview, rateLimits, usageSubject }) => {
      await reconcileExpiredAdmissions();
      const pressure = await inspectStoragePressure?.();
      if (pressure && pressure.level !== 'normal') {
        if (pressure.level === 'paused') await reconcileFiles();
        const quota = await quotaWithStorage(
          accounting,
          usageSubject,
          now,
          pressure,
          undefined,
          rateLimits,
        );
        throw new DownloadAdmissionError({
          allowed: false,
          limit: 'disk_pressure',
          quota,
          retryAfterSeconds: 30,
        });
      }
      const taskId = randomUUID();
      const taskToken = randomBytes(32).toString('base64url');
      const { expiresAt: _previewExpiresAt, ...trustedPreview } = preview;
      const admission = await accounting.admit({
        cacheKey: `${preview.videoId}:${preview.formatId}`,
        estimatedBytes: preview.estimatedBytes,
        now,
        pendingExpiresAt: Date.now() + DOWNLOAD_ADMISSION_LEASE_MS,
        rateLimits,
        taskId,
        usageSubject,
      });
      if (!admission.allowed) throw new DownloadAdmissionError(admission);
      let quota = pressure
        ? await quotaWithStorage(
            accounting,
            usageSubject,
            now,
            pressure,
            admission.quota,
            rateLimits,
          )
        : admission.quota;
      if (admission.artifact || admission.reuseSourceTaskId) {
        const reusedTask: ReusedTaskRecord = {
          artifact: admission.artifact,
          ...createTaskAuthorization(ownerSubject, hashTaskToken(taskToken)),
          cancelled: false,
          createdAt: now,
          sourceTaskId: admission.artifact?.storageTaskId ?? admission.reuseSourceTaskId!,
          taskId,
        };
        try {
          await saveReusedTask(redis, reusedTask);
          await accounting.commitAdmission(taskId);
          await accounting.settleReused(taskId);
          observability.info('task.reused', {
            sourceTaskId: reusedTask.sourceTaskId,
            taskId,
          });
        } catch (error) {
          await deleteReusedTask(redis, taskId);
          await accounting.releaseReuseFollower(reusedTask.sourceTaskId, taskId);
          await accounting.rollbackAdmission(taskId);
          throw error;
        }
        return { quota, status: 'queued', taskId, taskToken };
      }
      const reservationBytes = preview.estimatedBytes ?? DOWNLOAD_UNKNOWN_SIZE_RESERVATION;
      const storageReserved = await accounting.reserveStorage({
        measuredDirectoryBytes: pressure?.directoryBytes ?? 0,
        reservationBytes,
        taskId,
      });
      if (!storageReserved) {
        await accounting.rollbackAdmission(taskId);
        quota = await quotaWithStorage(
          accounting,
          usageSubject,
          now,
          pressure ?? normalStoragePressure(now),
          undefined,
          rateLimits,
        );
        throw new DownloadAdmissionError({
          allowed: false,
          limit: 'storage_capacity',
          quota: { ...quota, availability: 'storage_full' },
          retryAfterSeconds: 30,
        });
      }
      try {
        await queue.add(
          'download',
          {
            authorizationVersion: 2,
            createdAt: now,
            ownerSubject,
            preview: trustedPreview,
            reusedArtifact: admission.artifact,
            taskId,
            tokenHash: hashTaskToken(taskToken),
          },
          {
            attempts: DOWNLOAD_MAX_ATTEMPTS,
            backoff: { delay: 100, type: 'exponential' },
            jobId: taskId,
            removeOnComplete: { age: DOWNLOAD_TASK_RECORD_TTL_SECONDS },
            removeOnFail: { age: DOWNLOAD_TASK_RECORD_TTL_SECONDS },
          },
        );
        await accounting.commitAdmission(taskId);
        observability.info('task.queued', { taskId });
      } catch (error) {
        let queuedJob: Job<DownloadJobData, DownloadJobResult, 'download'> | undefined;
        try {
          queuedJob = await queue.getJob(taskId);
        } catch {
          throw error;
        }
        if (!queuedJob) {
          await accounting.rollbackAdmission(taskId);
          throw error;
        }
        await accounting.commitAdmission(taskId);
      }
      quota = pressure
        ? await quotaWithStorage(
            accounting,
            usageSubject,
            now,
            pressure,
            admission.quota,
            rateLimits,
          )
        : admission.quota;
      return { quota, status: 'queued', taskId, taskToken };
    },
    getQuota: async (input) => {
      await reconcileExpiredAdmissions();
      const [quota, pressure] = await Promise.all([
        accounting.getQuota(input.usageSubject, input.now, input.rateLimits),
        inspectStoragePressure?.(),
      ]);
      return pressure
        ? quotaWithStorage(
            accounting,
            input.usageSubject,
            input.now,
            pressure,
            quota,
            input.rateLimits,
          )
        : quota;
    },
    getTask: async (input) => {
      const reusedTask = await getAuthorizedReusedTask(redis, input);
      if (reusedTask) {
        const snapshot = await createReusedTaskSnapshot({
          downloadsDirectory: options.downloadsDirectory,
          now: input.now,
          queue,
          redis,
          task: reusedTask,
        });
        if (snapshot.status === 'expired') {
          await compactExpiredReusedTask(redis, reusedTask, Date.parse(snapshot.expiresAt));
        }
        return snapshot;
      }
      const job = await getAuthorizedJob(queue, input);
      if (!job) {
        const cancellation =
          (await getAuthorizedCancellation(redis, input)) ??
          (await getAuthorizedOwnerCancellation(redis, input));
        if (cancellation) {
          return createCancelledSnapshot({
            attempt: getFinishedAttempt(cancellation.attemptsMade, DOWNLOAD_MAX_ATTEMPTS),
            maxAttempts: DOWNLOAD_MAX_ATTEMPTS,
            taskId: cancellation.taskId,
          });
        }
        const expiredTask = await readExpiredTask(redis, input.taskId);
        return expiredTask &&
          expiredTaskAuthorizationMatches(expiredTask, presentedTaskAuthorization(input))
          ? createExpiredSnapshot({
              expiresAt: expiredTask.expiresAt,
              taskId: input.taskId,
            })
          : null;
      }

      const ownerCancellation = await getAuthorizedOwnerCancellation(redis, input);
      if (ownerCancellation) {
        return createCancelledSnapshot({
          attempt: getAttempt(ownerCancellation.attemptsMade, DOWNLOAD_MAX_ATTEMPTS),
          maxAttempts: DOWNLOAD_MAX_ATTEMPTS,
          taskId: input.taskId,
        });
      }
      const cancellation = await getAuthorizedCancellation(redis, input);
      const state = await job.getState();
      let snapshotJob = job;
      if (state === 'failed') {
        await accounting.settleFailed(input.taskId);
        snapshotJob = (await getAuthorizedJob(queue, input)) ?? job;
      }
      if (
        cancellation &&
        ((await hasCancellationAck(redis, input.taskId)) ||
          (state === 'failed' && snapshotJob.failedReason === 'TASK_CANCELLED'))
      ) {
        return cancelledSnapshotFromJob(snapshotJob);
      }

      return createJobSnapshot({
        cancellation: Boolean(cancellation),
        downloadsDirectory: options.downloadsDirectory,
        job: snapshotJob,
        now: input.now,
        queue,
        redis,
        state,
        taskId: input.taskId,
      });
    },
    start: async () => {
      await queue.setGlobalConcurrency(1);
      await queue.waitUntilReady();
      await reconcileExpiredAdmissions();
      await reconcileRecoveredState();
      await reconcileFiles();
      if (inspectStoragePressure) {
        const monitorPressure = async (): Promise<void> => {
          const pressure = await inspectStoragePressure();
          if (pressure.level === 'paused') await reconcileFiles();
        };
        await monitorPressure();
        pressureTimer = setInterval(
          () => void monitorPressure().catch(() => undefined),
          options.pressureCheckIntervalMs ?? DEFAULT_PRESSURE_CHECK_INTERVAL_MS,
        );
        pressureTimer.unref();
      }
      reconciliationTimer = setInterval(() => {
        void reconcileExpiredAdmissions().catch(() => undefined);
      }, DOWNLOAD_ADMISSION_LEASE_MS);
      reconciliationTimer.unref();
      if (options.downloadsDirectory) {
        cleanupTimer = setInterval(
          () => void reconcileFiles().catch(() => undefined),
          options.cleanupIntervalMs ?? DEFAULT_FILE_CLEANUP_INTERVAL_MS,
        );
        cleanupTimer.unref();
      }
    },
  };
}

async function quotaWithStorage(
  accounting: DownloadAccountingStore,
  usageSubject: string,
  now: number,
  pressure: StoragePressureSnapshot,
  quota?: DownloadQuota,
  rateLimits?: DownloadRateLimits,
): Promise<DownloadQuota> {
  const [base, capacity] = await Promise.all([
    quota ?? accounting.getQuota(usageSubject, now, rateLimits),
    accounting.getStorageCapacity(pressure.directoryBytes),
  ]);
  return {
    ...base,
    availability:
      pressure.level === 'normal'
        ? capacity.full
          ? 'storage_full'
          : 'available'
        : 'disk_pressure',
    storageBytesRemaining: capacity.remainingBytes,
  };
}

function normalStoragePressure(now: number): StoragePressureSnapshot {
  return { checkedAt: now, directoryBytes: 0, hostUsedPercent: 0, level: 'normal' };
}

async function getAuthorizedReusedTask(
  redis: Redis,
  input: TaskAuthorizationInput,
): Promise<ReusedTaskRecord | null> {
  const task = await readReusedTask(redis, input.taskId);
  if (!task || !taskAuthorizationMatches(task, presentedTaskAuthorization(input))) {
    return null;
  }
  return task;
}

function createAuthorizedDownload(artifact: ReusableArtifact): AuthorizedDownload {
  return {
    expiresAt: artifact.expiresAt,
    fileName: artifact.fileName,
    internalPath: `/protected-downloads/${artifact.storageTaskId}/video.mp4`,
  };
}

async function waitForCancellationAck(redis: Redis, taskId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await hasCancellationAck(redis, taskId)) return true;
    await delay(25);
  }
  return false;
}

async function hasCancellationAck(redis: Redis, taskId: string): Promise<boolean> {
  return (await redis.exists(`${DOWNLOAD_CANCEL_ACK_KEY_PREFIX}${taskId}`)) === 1;
}

async function acknowledgeCancellation(redis: Redis, taskId: string): Promise<void> {
  await redis.set(`${DOWNLOAD_CANCEL_ACK_KEY_PREFIX}${taskId}`, '1', 'EX', 60);
}

interface CancellationRecord extends StoredTaskAuthorization {
  attemptsMade: number;
  taskId: string;
}

function cancellationKey(taskId: string): string {
  return `${DOWNLOAD_CANCEL_KEY_PREFIX}${taskId}`;
}

function ownerCancellationKey(taskId: string): string {
  return `${DOWNLOAD_OWNER_CANCEL_KEY_PREFIX}${taskId}`;
}

function createCancellationRecord(data: DownloadJobData, attemptsMade: number): CancellationRecord {
  return {
    attemptsMade,
    ...createTaskAuthorization(data.ownerSubject, data.tokenHash),
    taskId: data.taskId,
  };
}

async function getAuthorizedCancellation(
  redis: Redis,
  input: TaskAuthorizationInput,
): Promise<CancellationRecord | null> {
  return getAuthorizedCancellationAtKey(redis, cancellationKey(input.taskId), input);
}

async function getAuthorizedOwnerCancellation(
  redis: Redis,
  input: TaskAuthorizationInput,
): Promise<CancellationRecord | null> {
  return getAuthorizedCancellationAtKey(redis, ownerCancellationKey(input.taskId), input);
}

async function getAuthorizedCancellationAtKey(
  redis: Redis,
  key: string,
  input: TaskAuthorizationInput,
): Promise<CancellationRecord | null> {
  const raw = await redis.get(key);
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as Partial<CancellationRecord>;
    const authorization = parseStoredTaskAuthorization(record);
    if (
      record.taskId !== input.taskId ||
      typeof record.attemptsMade !== 'number' ||
      !authorization ||
      !taskAuthorizationMatches(authorization, presentedTaskAuthorization(input))
    ) {
      return null;
    }
    return {
      attemptsMade: record.attemptsMade,
      ...authorization,
      taskId: record.taskId,
    };
  } catch {
    return null;
  }
}

export function hashTaskToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

function taskTokensMatch(expectedHash: string, token: string): boolean {
  return timingSafeDigestEqual(expectedHash, hashTaskToken(token));
}

async function getAuthorizedJob(
  queue: Queue<DownloadJobData, DownloadJobResult, 'download'>,
  input: TaskAuthorizationInput,
): Promise<Job<DownloadJobData, DownloadJobResult, 'download'> | null> {
  const job = await queue.getJob(input.taskId);
  if (!job || !taskTokensMatch(job.data.tokenHash, input.taskToken)) return null;
  if (readTaskOwnerSubject(job.data) !== input.ownerSubject) return null;
  return job;
}

function presentedTaskAuthorization(input: TaskAuthorizationInput): PresentedTaskAuthorization {
  return {
    ownerSubject: input.ownerSubject,
    tokenHash: hashTaskToken(input.taskToken),
  };
}
