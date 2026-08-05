import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';

import {
  DOWNLOAD_MAX_ATTEMPTS,
  type DownloadJobData,
  type DownloadJobProgress,
  type DownloadJobResult,
  type DownloadTaskResponse,
} from '@ifnet/contracts';
import { DOWNLOAD_ADMISSION_LEASE_MS, type ReusableArtifact } from '@ifnet/download-accounting';

import {
  artifactFileExists,
  artifactFromJob,
  hasExpiredMarker,
  type DownloadQueue,
} from './file-lifecycle.js';
import { readExpiredTask } from './expired-task-store.js';
import type { ReusedTaskRecord } from './reused-task-store.js';

export async function resolveReusedArtifact(
  queue: DownloadQueue,
  task: ReusedTaskRecord,
): Promise<ReusableArtifact | null> {
  if (task.artifact) return task.artifact;
  const source = await queue.getJob(task.sourceTaskId);
  if (!source || (await source.getState()) !== 'completed') return null;
  return artifactFromJob(source);
}

export async function createReusedTaskSnapshot(input: {
  downloadsDirectory?: string;
  now: number;
  queue: DownloadQueue;
  redis: Redis;
  task: ReusedTaskRecord;
}): Promise<DownloadTaskResponse> {
  if (input.task.cancelled) {
    return createCancelledSnapshot({
      attempt: 1,
      maxAttempts: DOWNLOAD_MAX_ATTEMPTS,
      taskId: input.task.taskId,
    });
  }
  let snapshot: DownloadTaskResponse;
  if (input.task.artifact) {
    snapshot = createArtifactSnapshot({
      artifact: input.task.artifact,
      available:
        !(await hasExpiredMarker(input.redis, input.task.sourceTaskId)) &&
        (await artifactFileExists(input.downloadsDirectory, input.task.artifact)),
      now: input.now,
      taskId: input.task.taskId,
    });
  } else {
    const source = await input.queue.getJob(input.task.sourceTaskId);
    if (!source) {
      const expiredSource = await readExpiredTask(input.redis, input.task.sourceTaskId);
      snapshot = expiredSource
        ? createExpiredSnapshot({
            expiresAt: expiredSource.expiresAt,
            taskId: input.task.taskId,
          })
        : createMissingSourceSnapshot(input.task, input.now);
    } else {
      const state = await source.getState();
      snapshot = await createJobSnapshot({
        cancellation: false,
        canCancelOverride: true,
        downloadsDirectory: input.downloadsDirectory,
        job: source,
        now: input.now,
        queue: input.queue,
        queueTaskId: input.task.sourceTaskId,
        redis: input.redis,
        state,
        taskId: input.task.taskId,
      });
    }
  }

  return snapshot;
}

export async function createJobSnapshot(input: {
  cancellation: boolean;
  canCancelOverride?: boolean;
  downloadsDirectory?: string;
  job: Job<DownloadJobData, DownloadJobResult, 'download'>;
  now: number;
  queue: DownloadQueue;
  queueTaskId?: string;
  redis: Redis;
  state: string;
  taskId: string;
}): Promise<DownloadTaskResponse> {
  const maxAttempts = input.job.opts.attempts ?? DOWNLOAD_MAX_ATTEMPTS;
  const attemptsMade = input.job.attemptsMade + input.job.stalledCounter;
  const attempt = getAttempt(attemptsMade, maxAttempts);
  if (input.state === 'unknown') {
    const expiredTask = await readExpiredTask(input.redis, input.job.data.taskId);
    if (expiredTask) {
      return createExpiredSnapshot({ expiresAt: expiredTask.expiresAt, taskId: input.taskId });
    }
  }
  if (input.state === 'completed' && input.job.returnvalue) {
    const artifact = artifactFromJob(input.job)!;
    return createArtifactSnapshot({
      artifact,
      attempt,
      available:
        !(await hasExpiredMarker(input.redis, input.job.data.taskId)) &&
        (await artifactFileExists(input.downloadsDirectory, artifact)),
      now: input.now,
      maxAttempts,
      taskId: input.taskId,
    });
  }
  if (input.state === 'completed') return createMissingSourceSnapshot(input.job.data, input.now);
  if (input.state === 'failed') {
    if (input.job.failedReason === 'DOWNLOAD_UPSTREAM_FAILURE' && attemptsMade < maxAttempts) {
      return {
        attempt: getAttempt(attemptsMade, maxAttempts),
        canCancel: true,
        maxAttempts,
        queuePosition: await getQueuePosition(
          input.queue,
          input.queueTaskId ?? input.taskId,
          input.state,
        ),
        status: 'queued',
        taskId: input.taskId,
      };
    }
    return {
      attempt: getFinishedAttempt(attemptsMade, maxAttempts),
      canCancel: false,
      error: downloadFailure(input.job.failedReason),
      maxAttempts,
      status: 'failed',
      taskId: input.taskId,
    };
  }
  if (input.state === 'active') {
    const progress = input.job.progress as Partial<DownloadJobProgress>;
    return {
      attempt,
      canCancel: input.canCancelOverride ?? (!input.cancellation && progress.status !== 'merging'),
      downloadedBytes: Number(progress.downloadedBytes ?? 0),
      maxAttempts,
      progressPercent: Number(progress.progressPercent ?? 0),
      status: progress.status === 'merging' ? 'merging' : 'downloading',
      taskId: input.taskId,
    };
  }
  return {
    attempt,
    canCancel: true,
    maxAttempts,
    queuePosition: await getQueuePosition(
      input.queue,
      input.queueTaskId ?? input.taskId,
      input.state,
    ),
    status: 'queued',
    taskId: input.taskId,
  };
}

export function cancelledSnapshotFromJob(
  job: Job<DownloadJobData, DownloadJobResult, 'download'>,
): DownloadTaskResponse {
  const maxAttempts = job.opts.attempts ?? DOWNLOAD_MAX_ATTEMPTS;
  return createCancelledSnapshot({
    attempt: getFinishedAttempt(job.attemptsMade + job.stalledCounter, maxAttempts),
    maxAttempts,
    taskId: job.data.taskId,
  });
}

export function createCancelledSnapshot(input: {
  attempt: number;
  maxAttempts: number;
  taskId: string;
}): DownloadTaskResponse {
  return {
    attempt: input.attempt,
    canCancel: false,
    error: { code: 'TASK_CANCELLED', message: '任务已取消。' },
    maxAttempts: input.maxAttempts,
    status: 'cancelled',
    taskId: input.taskId,
  };
}

export function createExpiredSnapshot(input: {
  expiresAt: number;
  taskId: string;
}): DownloadTaskResponse {
  return {
    attempt: 1,
    canCancel: false,
    expiresAt: new Date(input.expiresAt).toISOString(),
    expiresInSeconds: 0,
    maxAttempts: DOWNLOAD_MAX_ATTEMPTS,
    status: 'expired',
    taskId: input.taskId,
  };
}

export function getAttempt(attemptsMade: number, maxAttempts: number): number {
  return Math.min(maxAttempts, Math.max(1, attemptsMade + 1));
}

export function getFinishedAttempt(attemptsMade: number, maxAttempts: number): number {
  return Math.min(maxAttempts, Math.max(1, attemptsMade));
}

function createArtifactSnapshot(input: {
  artifact: ReusableArtifact;
  attempt?: number;
  available: boolean;
  maxAttempts?: number;
  now: number;
  taskId: string;
}): DownloadTaskResponse {
  const expiresAt = new Date(input.artifact.expiresAt).toISOString();
  const attempt = input.attempt ?? 1;
  const maxAttempts = input.maxAttempts ?? DOWNLOAD_MAX_ATTEMPTS;
  if (!input.available || input.artifact.expiresAt <= input.now) {
    return {
      attempt,
      canCancel: false,
      expiresAt,
      expiresInSeconds: 0,
      maxAttempts,
      status: 'expired',
      taskId: input.taskId,
    };
  }
  return {
    attempt,
    canCancel: false,
    downloadUrl: `/api/tasks/${input.taskId}/download`,
    expiresAt,
    expiresInSeconds: Math.max(0, Math.ceil((input.artifact.expiresAt - input.now) / 1_000)),
    fileSize: input.artifact.fileSize,
    maxAttempts,
    status: 'completed',
    taskId: input.taskId,
  };
}

function createMissingSourceSnapshot(
  task: Pick<ReusedTaskRecord, 'createdAt' | 'taskId'>,
  now: number,
): DownloadTaskResponse {
  if (now - task.createdAt < DOWNLOAD_ADMISSION_LEASE_MS) {
    return {
      attempt: 1,
      canCancel: true,
      maxAttempts: DOWNLOAD_MAX_ATTEMPTS,
      queuePosition: 1,
      status: 'queued',
      taskId: task.taskId,
    };
  }
  return {
    attempt: 1,
    canCancel: false,
    error: downloadFailure('DOWNLOAD_SERVER_ERROR'),
    maxAttempts: DOWNLOAD_MAX_ATTEMPTS,
    status: 'failed',
    taskId: task.taskId,
  };
}

function downloadFailure(
  reason: string,
): Extract<DownloadTaskResponse, { status: 'failed' }>['error'] {
  switch (reason) {
    case 'DOWNLOAD_FILE_TOO_LARGE':
      return { code: 'DOWNLOAD_FILE_TOO_LARGE', message: '视频文件超过 500 MB，任务已终止。' };
    case 'DOWNLOAD_PROCESS_UNAVAILABLE':
      return {
        code: 'DOWNLOAD_PROCESS_UNAVAILABLE',
        message: '下载服务暂时无法启动，请稍后重试。',
      };
    case 'DOWNLOAD_SERVER_ERROR':
      return { code: 'DOWNLOAD_SERVER_ERROR', message: '服务器处理文件失败，请稍后重新创建任务。' };
    case 'DOWNLOAD_TIMEOUT':
      return { code: 'DOWNLOAD_TIMEOUT', message: '下载任务运行超时，已终止。' };
    case 'DOWNLOAD_UPSTREAM_FAILURE':
      return {
        code: 'DOWNLOAD_UPSTREAM_FAILURE',
        message: '上游视频下载失败，请稍后重新创建任务。',
      };
    default:
      return { code: 'DOWNLOAD_SERVER_ERROR', message: '服务器处理文件失败，请稍后重新创建任务。' };
  }
}

async function getQueuePosition(
  queue: DownloadQueue,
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
