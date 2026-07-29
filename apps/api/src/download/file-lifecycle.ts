import { access, mkdir, readdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Queue, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import {
  DOWNLOAD_EXPIRED_KEY_PREFIX,
  type DownloadJobData,
  type DownloadJobResult,
} from '@ifnet/contracts';
import type { DownloadAccountingStore, ReusableArtifact } from '@ifnet/download-accounting';

import { DOWNLOAD_TASK_RECORD_TTL_SECONDS } from './reused-task-store.js';

export type DownloadQueue = Queue<DownloadJobData, DownloadJobResult, 'download'>;
type DownloadJob = Job<DownloadJobData, DownloadJobResult, 'download'>;

export function artifactFromJob(job: DownloadJob): ReusableArtifact | null {
  if (!job.returnvalue) return null;
  return {
    expiresAt: job.returnvalue.expiresAt,
    fileName: job.returnvalue.fileName,
    fileSize: job.returnvalue.fileSize,
    storageTaskId: job.returnvalue.storageTaskId ?? job.data.taskId,
  };
}

export async function artifactFileExists(
  downloadsDirectory: string | undefined,
  artifact: ReusableArtifact,
): Promise<boolean> {
  if (!downloadsDirectory) return true;
  try {
    await access(resolve(downloadsDirectory, artifact.storageTaskId, 'video.mp4'));
    return true;
  } catch {
    return false;
  }
}

export async function hasExpiredMarker(redis: Redis, taskId: string): Promise<boolean> {
  return (await redis.exists(expiredKey(taskId))) === 1;
}

export async function reconcileDownloadFiles(input: {
  accounting: Pick<DownloadAccountingStore, 'invalidateArtifact' | 'releaseStorage'>;
  downloadsDirectory: string;
  now: number;
  onEvent?: (event: string, fields?: Readonly<Record<string, unknown>>) => void;
  queue: DownloadQueue;
  redis: Redis;
}): Promise<void> {
  await mkdir(input.downloadsDirectory, { recursive: true });
  const [active, waiting, delayed, completed] = await Promise.all([
    input.queue.getActive(0, -1),
    input.queue.getWaiting(0, -1),
    input.queue.getDelayed(0, -1),
    input.queue.getCompleted(0, -1),
  ]);
  const retainedDirectories = new Set(
    [...active, ...waiting, ...delayed].map((job) => job.data.taskId),
  );

  for (const job of completed) {
    const artifact = artifactFromJob(job);
    if (!artifact) continue;
    const available = await artifactFileExists(input.downloadsDirectory, artifact);
    if (artifact.expiresAt > input.now && available) {
      retainedDirectories.add(artifact.storageTaskId);
    } else {
      await expireArtifact(input, job, artifact);
    }
  }

  const entries = await readdir(input.downloadsDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (retainedDirectories.has(entry.name) || (await shouldRetainAtDeletion(input, entry.name))) {
      continue;
    }
    await rm(resolve(input.downloadsDirectory, entry.name), { force: true, recursive: true });
    await input.accounting.releaseStorage(entry.name);
    input.onEvent?.('file.orphan_removed');
  }
}

async function shouldRetainAtDeletion(
  input: Parameters<typeof reconcileDownloadFiles>[0],
  directoryName: string,
): Promise<boolean> {
  const job = await input.queue.getJob(directoryName);
  if (!job) return false;
  const state = await job.getState();
  if (state === 'active' || state === 'waiting' || state === 'delayed') return true;
  if (state !== 'completed') return false;

  const artifact = artifactFromJob(job);
  if (!artifact) return false;
  const available = await artifactFileExists(input.downloadsDirectory, artifact);
  if (artifact.expiresAt > input.now && available) return true;
  await expireArtifact(input, job, artifact);
  return false;
}

async function expireArtifact(
  input: Parameters<typeof reconcileDownloadFiles>[0],
  job: DownloadJob,
  artifact: ReusableArtifact,
): Promise<void> {
  await Promise.all([
    input.redis.set(
      expiredKey(job.data.taskId),
      String(artifact.expiresAt),
      'EX',
      DOWNLOAD_TASK_RECORD_TTL_SECONDS,
    ),
    input.accounting.invalidateArtifact(
      `${job.data.preview.videoId}:${job.data.preview.formatId}`,
      artifact.storageTaskId,
    ),
    input.accounting.releaseStorage(artifact.storageTaskId),
  ]);
  input.onEvent?.('artifact.expired', { taskId: job.data.taskId });
}

function expiredKey(taskId: string): string {
  return `${DOWNLOAD_EXPIRED_KEY_PREFIX}${taskId}`;
}
