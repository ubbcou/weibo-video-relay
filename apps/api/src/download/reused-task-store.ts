import type { Redis } from 'ioredis';

import { DOWNLOAD_REUSED_TASK_KEY_PREFIX } from '@ifnet/contracts';
import type { ReusableArtifact } from '@ifnet/download-accounting';

import {
  DOWNLOAD_TASK_RECORD_TTL_SECONDS,
  expiredTaskKey,
  serializeExpiredTask,
  type ExpiredTaskRecord,
} from './expired-task-store.js';
import { createTaskAuthorizationHash } from './task-authorization.js';

export interface ReusedTaskRecord {
  artifact?: ReusableArtifact;
  authorizationHash: string;
  cancelled: boolean;
  createdAt: number;
  sourceTaskId: string;
  taskId: string;
}

export async function saveReusedTask(redis: Redis, task: ReusedTaskRecord): Promise<void> {
  await redis.set(
    reusedTaskKey(task.taskId),
    JSON.stringify(task),
    'EX',
    DOWNLOAD_TASK_RECORD_TTL_SECONDS,
  );
}

export async function readReusedTask(
  redis: Redis,
  taskId: string,
): Promise<ReusedTaskRecord | null> {
  const raw = await redis.get(reusedTaskKey(taskId));
  if (!raw) return null;
  try {
    return parseReusedTaskRecord(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export async function deleteReusedTask(redis: Redis, taskId: string): Promise<void> {
  await redis.del(reusedTaskKey(taskId));
}

export async function compactExpiredReusedTask(
  redis: Redis,
  task: Pick<ReusedTaskRecord, 'authorizationHash' | 'taskId'>,
  expiresAt: number,
): Promise<void> {
  const expiredTask: ExpiredTaskRecord = {
    authorizationHash: task.authorizationHash,
    expiresAt,
  };
  await redis
    .multi()
    .set(
      expiredTaskKey(task.taskId),
      serializeExpiredTask(expiredTask),
      'EX',
      DOWNLOAD_TASK_RECORD_TTL_SECONDS,
    )
    .del(reusedTaskKey(task.taskId))
    .exec();
}

function reusedTaskKey(taskId: string): string {
  return `${DOWNLOAD_REUSED_TASK_KEY_PREFIX}${taskId}`;
}

function parseReusedTaskRecord(value: unknown): ReusedTaskRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const task = value as Record<string, unknown>;
  const valid =
    (task.artifact === undefined || isReusableArtifact(task.artifact)) &&
    typeof task.cancelled === 'boolean' &&
    typeof task.createdAt === 'number' &&
    typeof task.sourceTaskId === 'string' &&
    typeof task.taskId === 'string';
  if (!valid) return null;

  const authorizationHash =
    typeof task.authorizationHash === 'string'
      ? task.authorizationHash
      : typeof task.clientIp === 'string' && typeof task.tokenHash === 'string'
        ? createTaskAuthorizationHash(task.clientIp, task.tokenHash)
        : undefined;
  if (!authorizationHash) return null;

  return {
    ...(task.artifact === undefined ? {} : { artifact: task.artifact as ReusableArtifact }),
    authorizationHash,
    cancelled: task.cancelled as boolean,
    createdAt: task.createdAt as number,
    sourceTaskId: task.sourceTaskId as string,
    taskId: task.taskId as string,
  };
}

function isReusableArtifact(value: unknown): value is ReusableArtifact {
  if (typeof value !== 'object' || value === null) return false;
  const artifact = value as Record<string, unknown>;
  return (
    typeof artifact.expiresAt === 'number' &&
    typeof artifact.fileName === 'string' &&
    typeof artifact.fileSize === 'number' &&
    typeof artifact.storageTaskId === 'string'
  );
}
