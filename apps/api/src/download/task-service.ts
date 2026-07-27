import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { Queue, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import {
  DOWNLOAD_QUEUE_NAME,
  DOWNLOAD_CANCEL_ACK_KEY_PREFIX,
  DOWNLOAD_CANCEL_KEY_PREFIX,
  DOWNLOAD_MAX_ATTEMPTS,
  type CreateDownloadTaskResponse,
  type DownloadJobData,
  type DownloadJobProgress,
  type DownloadJobResult,
  type DownloadTaskResponse,
} from '@ifnet/contracts';
import {
  DOWNLOAD_ADMISSION_LEASE_MS,
  createRedisDownloadAccountingStore,
  type AdmissionDecision,
  type DownloadAccountingStore,
  type DownloadQuota,
} from '@ifnet/download-accounting';

import type { PreviewTokenPayload } from '../preview/preview-token.js';

export type CreatedDownloadTask = CreateDownloadTaskResponse;

export type DownloadTaskSnapshot = DownloadTaskResponse;

export interface AuthorizedDownload {
  expiresAt: number;
  fileName: string;
  internalPath: string;
}

interface TaskAuthorizationInput {
  clientIp: string;
  now: number;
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
    clientIp: string;
    now: number;
    preview: PreviewTokenPayload;
  }) => Promise<CreatedDownloadTask>;
  getQuota: (input: { clientIp: string; now: number }) => Promise<DownloadQuota>;
  getTask: (input: TaskAuthorizationInput) => Promise<DownloadTaskSnapshot | null>;
  start: () => Promise<void>;
}

export class DownloadAdmissionError extends Error {
  constructor(public readonly decision: Extract<AdmissionDecision, { allowed: false }>) {
    super(`Download admission rejected: ${decision.limit}`);
  }
}

export function createBullDownloadTaskService(
  redis: Redis,
  queueName = DOWNLOAD_QUEUE_NAME,
  accounting: DownloadAccountingStore = createRedisDownloadAccountingStore(redis),
): DownloadTaskService {
  const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(queueName, {
    connection: redis,
  });
  let reconciliationTimer: ReturnType<typeof setInterval> | undefined;
  let reconciliation: Promise<void> | undefined;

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

  return {
    authorizeDownload: async (input) => {
      const job = await getAuthorizedJob(queue, input);
      if (!job) return null;
      const state = await job.getState();
      if (state !== 'completed' || !job.returnvalue || job.returnvalue.expiresAt <= input.now) {
        return null;
      }
      return {
        expiresAt: job.returnvalue.expiresAt,
        fileName: job.returnvalue.fileName,
        internalPath: `/protected-downloads/${job.returnvalue.storageTaskId ?? job.data.taskId}/video.mp4`,
      };
    },
    close: async () => {
      if (reconciliationTimer) clearInterval(reconciliationTimer);
      await queue.close();
    },
    cancelTask: async (input) => {
      const job = await getAuthorizedJob(queue, input);
      if (!job) {
        return (await getAuthorizedCancellation(redis, input)) ? 'not-cancellable' : null;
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
      return createCancelledSnapshot(job);
    },
    createTask: async ({ clientIp, now, preview }) => {
      await reconcileExpiredAdmissions();
      const taskId = randomUUID();
      const taskToken = randomBytes(32).toString('base64url');
      const { expiresAt: _previewExpiresAt, ...trustedPreview } = preview;
      const admission = await accounting.admit({
        cacheKey: `${preview.videoId}:${preview.formatId}`,
        clientIp,
        estimatedBytes: preview.estimatedBytes,
        now,
        pendingExpiresAt: Date.now() + DOWNLOAD_ADMISSION_LEASE_MS,
        taskId,
      });
      if (!admission.allowed) throw new DownloadAdmissionError(admission);
      try {
        await queue.add(
          'download',
          {
            clientIp,
            createdAt: now,
            preview: trustedPreview,
            reusedArtifact: admission.artifact,
            taskId,
            tokenHash: hashTaskToken(taskToken),
          },
          {
            attempts: DOWNLOAD_MAX_ATTEMPTS,
            backoff: { delay: 100, type: 'exponential' },
            jobId: taskId,
            removeOnComplete: false,
            removeOnFail: false,
          },
        );
        await accounting.commitAdmission(taskId);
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
      return { quota: admission.quota, status: 'queued', taskId, taskToken };
    },
    getQuota: async (input) => {
      await reconcileExpiredAdmissions();
      return accounting.getQuota(input.clientIp, input.now);
    },
    getTask: async (input) => {
      const job = await getAuthorizedJob(queue, input);
      if (!job) {
        const cancellation = await getAuthorizedCancellation(redis, input);
        return cancellation
          ? createCancelledSnapshot({
              attemptsMade: cancellation.attemptsMade,
              data: cancellation,
              opts: { attempts: DOWNLOAD_MAX_ATTEMPTS },
            })
          : null;
      }

      const cancellation = await getAuthorizedCancellation(redis, input);
      const state = await job.getState();
      if (
        cancellation &&
        ((await hasCancellationAck(redis, input.taskId)) ||
          (state === 'failed' && job.failedReason === 'TASK_CANCELLED'))
      ) {
        return createCancelledSnapshot(job);
      }

      const maxAttempts = job.opts.attempts ?? DOWNLOAD_MAX_ATTEMPTS;
      const attempt = getAttempt(job.attemptsMade, maxAttempts);
      if (state === 'completed' && job.returnvalue) {
        if (job.returnvalue.expiresAt <= input.now) return null;
        return {
          downloadUrl: `/api/tasks/${input.taskId}/download`,
          attempt,
          canCancel: false,
          expiresAt: new Date(job.returnvalue.expiresAt).toISOString(),
          fileSize: job.returnvalue.fileSize,
          maxAttempts,
          status: 'completed',
          taskId: input.taskId,
        };
      }
      if (state === 'failed') {
        if (job.failedReason === 'DOWNLOAD_UPSTREAM_FAILURE' && job.attemptsMade < maxAttempts) {
          return {
            attempt: getAttempt(job.attemptsMade, maxAttempts),
            canCancel: true,
            maxAttempts,
            queuePosition: await getQueuePosition(queue, input.taskId, state),
            status: 'queued',
            taskId: input.taskId,
          };
        }
        const failure = downloadFailure(job.failedReason);
        return {
          attempt: getFinishedAttempt(job.attemptsMade, maxAttempts),
          canCancel: false,
          error: failure,
          maxAttempts,
          status: 'failed',
          taskId: input.taskId,
        };
      }
      if (state === 'active') {
        const progress = job.progress as Partial<DownloadJobProgress>;
        return {
          attempt,
          canCancel: !cancellation && progress.status !== 'merging',
          downloadedBytes: Number(progress.downloadedBytes ?? 0),
          maxAttempts,
          progressPercent: Number(progress.progressPercent ?? 0),
          status: progress.status === 'merging' ? 'merging' : 'downloading',
          taskId: input.taskId,
        };
      }
      const queuePosition = await getQueuePosition(queue, input.taskId, state);
      return {
        attempt,
        canCancel: true,
        maxAttempts,
        queuePosition,
        status: 'queued',
        taskId: input.taskId,
      };
    },
    start: async () => {
      await queue.setGlobalConcurrency(1);
      await queue.waitUntilReady();
      await reconcileExpiredAdmissions();
      reconciliationTimer = setInterval(() => {
        void reconcileExpiredAdmissions().catch(() => undefined);
      }, DOWNLOAD_ADMISSION_LEASE_MS);
      reconciliationTimer.unref();
    },
  };
}

function downloadFailure(
  reason: string,
): Extract<DownloadTaskSnapshot, { status: 'failed' }>['error'] {
  switch (reason) {
    case 'DOWNLOAD_FILE_TOO_LARGE':
      return {
        code: 'DOWNLOAD_FILE_TOO_LARGE',
        message: '视频文件超过 500 MB，任务已终止。',
      };
    case 'DOWNLOAD_PROCESS_UNAVAILABLE':
      return {
        code: 'DOWNLOAD_PROCESS_UNAVAILABLE',
        message: '下载服务暂时无法启动，请稍后重试。',
      };
    case 'DOWNLOAD_SERVER_ERROR':
      return {
        code: 'DOWNLOAD_SERVER_ERROR',
        message: '服务器处理文件失败，请稍后重新创建任务。',
      };
    case 'DOWNLOAD_TIMEOUT':
      return {
        code: 'DOWNLOAD_TIMEOUT',
        message: '下载任务运行超时，已终止。',
      };
    case 'DOWNLOAD_UPSTREAM_FAILURE':
      return {
        code: 'DOWNLOAD_UPSTREAM_FAILURE',
        message: '上游视频下载失败，请稍后重新创建任务。',
      };
    default:
      return {
        code: 'DOWNLOAD_SERVER_ERROR',
        message: '服务器处理文件失败，请稍后重新创建任务。',
      };
  }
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

async function getQueuePosition(
  queue: Queue<DownloadJobData, DownloadJobResult, 'download'>,
  taskId: string,
  state: string,
): Promise<number> {
  const waiting = await queue.getWaiting(0, -1);
  if (state === 'delayed') {
    const delayed = await queue.getDelayed(0, -1);
    const delayedIndex = delayed.findIndex((job) => job.id === taskId);
    return waiting.length + Math.max(1, delayedIndex + 1);
  }
  const waitingIndex = waiting.findIndex((job) => job.id === taskId);
  return waitingIndex === -1 ? waiting.length + 1 : waitingIndex + 1;
}

interface CancellationRecord extends DownloadJobData {
  attemptsMade: number;
}

function cancellationKey(taskId: string): string {
  return `${DOWNLOAD_CANCEL_KEY_PREFIX}${taskId}`;
}

function createCancellationRecord(data: DownloadJobData, attemptsMade: number): CancellationRecord {
  return { ...data, attemptsMade };
}

async function getAuthorizedCancellation(
  redis: Redis,
  input: TaskAuthorizationInput,
): Promise<CancellationRecord | null> {
  const raw = await redis.get(cancellationKey(input.taskId));
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as CancellationRecord;
    if (
      record.taskId !== input.taskId ||
      record.clientIp !== input.clientIp ||
      !taskTokensMatch(record.tokenHash, input.taskToken)
    ) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

function createCancelledSnapshot(job: {
  attemptsMade: number;
  data: DownloadJobData;
  opts: { attempts?: number };
}): DownloadTaskSnapshot {
  const maxAttempts = job.opts.attempts ?? DOWNLOAD_MAX_ATTEMPTS;
  return {
    attempt: getFinishedAttempt(job.attemptsMade, maxAttempts),
    canCancel: false,
    error: { code: 'TASK_CANCELLED', message: '任务已取消。' },
    maxAttempts,
    status: 'cancelled',
    taskId: job.data.taskId,
  };
}

function getAttempt(attemptsMade: number, maxAttempts: number): number {
  return Math.min(maxAttempts, Math.max(1, attemptsMade + 1));
}

function getFinishedAttempt(attemptsMade: number, maxAttempts: number): number {
  return Math.min(maxAttempts, Math.max(1, attemptsMade));
}

export function hashTaskToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

function taskTokensMatch(expectedHash: string, token: string): boolean {
  const actualHash = hashTaskToken(token);
  const expected = Buffer.from(expectedHash);
  const actual = Buffer.from(actualHash);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function getAuthorizedJob(
  queue: Queue<DownloadJobData, DownloadJobResult, 'download'>,
  input: TaskAuthorizationInput,
): Promise<Job<DownloadJobData, DownloadJobResult, 'download'> | null> {
  const job = await queue.getJob(input.taskId);
  if (
    !job ||
    job.data.clientIp !== input.clientIp ||
    !taskTokensMatch(job.data.tokenHash, input.taskToken)
  ) {
    return null;
  }
  return job;
}
