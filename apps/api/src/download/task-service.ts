import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { Queue, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import {
  DOWNLOAD_QUEUE_NAME,
  type DownloadJobData,
  type DownloadJobProgress,
  type DownloadJobResult,
  type DownloadTaskResponse,
} from '@ifnet/contracts';

import type { PreviewTokenPayload } from '../preview/preview-token.js';

export interface CreatedDownloadTask {
  status: 'queued';
  taskId: string;
  taskToken: string;
}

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
  createTask: (input: {
    clientIp: string;
    now: number;
    preview: PreviewTokenPayload;
  }) => Promise<CreatedDownloadTask>;
  getTask: (input: TaskAuthorizationInput) => Promise<DownloadTaskSnapshot | null>;
  start: () => Promise<void>;
}

export function createBullDownloadTaskService(
  redis: Redis,
  queueName = DOWNLOAD_QUEUE_NAME,
): DownloadTaskService {
  const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(queueName, {
    connection: redis,
  });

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
        internalPath: `/protected-downloads/${job.data.taskId}/video.mp4`,
      };
    },
    close: async () => queue.close(),
    createTask: async ({ clientIp, now, preview }) => {
      const taskId = randomUUID();
      const taskToken = randomBytes(32).toString('base64url');
      const { expiresAt: _previewExpiresAt, ...trustedPreview } = preview;
      await queue.add(
        'download',
        {
          clientIp,
          createdAt: now,
          preview: trustedPreview,
          taskId,
          tokenHash: hashTaskToken(taskToken),
        },
        { jobId: taskId, removeOnComplete: false, removeOnFail: false },
      );
      return { status: 'queued', taskId, taskToken };
    },
    getTask: async (input) => {
      const job = await getAuthorizedJob(queue, input);
      if (!job) return null;

      const state = await job.getState();
      if (state === 'completed' && job.returnvalue) {
        if (job.returnvalue.expiresAt <= input.now) return null;
        return {
          downloadUrl: `/api/tasks/${input.taskId}/download`,
          expiresAt: new Date(job.returnvalue.expiresAt).toISOString(),
          fileSize: job.returnvalue.fileSize,
          status: 'completed',
          taskId: input.taskId,
        };
      }
      if (state === 'failed') {
        return {
          error: { code: 'DOWNLOAD_FAILED', message: '视频生成失败，请稍后重新创建任务。' },
          status: 'failed',
          taskId: input.taskId,
        };
      }
      if (state === 'active') {
        const progress = job.progress as Partial<DownloadJobProgress>;
        return {
          downloadedBytes: Number(progress.downloadedBytes ?? 0),
          status: progress.status === 'merging' ? 'merging' : 'downloading',
          taskId: input.taskId,
        };
      }
      return { status: 'queued', taskId: input.taskId };
    },
    start: async () => {
      await queue.setGlobalConcurrency(1);
      await queue.waitUntilReady();
    },
  };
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
