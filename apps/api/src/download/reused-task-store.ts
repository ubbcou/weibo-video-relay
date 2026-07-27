import type { Redis } from 'ioredis';

import { DOWNLOAD_REUSED_TASK_KEY_PREFIX } from '@ifnet/contracts';
import type { ReusableArtifact } from '@ifnet/download-accounting';

export const DOWNLOAD_TASK_RECORD_TTL_SECONDS = 2 * 24 * 60 * 60;

export interface ReusedTaskRecord {
  artifact?: ReusableArtifact;
  cancelled: boolean;
  clientIp: string;
  createdAt: number;
  sourceTaskId: string;
  taskId: string;
  tokenHash: string;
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
    const task = JSON.parse(raw) as unknown;
    return isReusedTaskRecord(task) ? task : null;
  } catch {
    return null;
  }
}

export async function deleteReusedTask(redis: Redis, taskId: string): Promise<void> {
  await redis.del(reusedTaskKey(taskId));
}

function reusedTaskKey(taskId: string): string {
  return `${DOWNLOAD_REUSED_TASK_KEY_PREFIX}${taskId}`;
}

function isReusedTaskRecord(value: unknown): value is ReusedTaskRecord {
  if (typeof value !== 'object' || value === null) return false;
  const task = value as Record<string, unknown>;
  return (
    (task.artifact === undefined || isReusableArtifact(task.artifact)) &&
    typeof task.cancelled === 'boolean' &&
    typeof task.clientIp === 'string' &&
    typeof task.createdAt === 'number' &&
    typeof task.sourceTaskId === 'string' &&
    typeof task.taskId === 'string' &&
    typeof task.tokenHash === 'string'
  );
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
