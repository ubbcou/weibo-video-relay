import type { Redis } from 'ioredis';

import { DOWNLOAD_EXPIRED_KEY_PREFIX } from '@ifnet/contracts';

import { taskAuthorizationMatches } from './task-authorization.js';

export const DOWNLOAD_TASK_RECORD_TTL_SECONDS = 2 * 24 * 60 * 60;

export interface ExpiredTaskRecord {
  authorizationHash: string;
  expiresAt: number;
}

export function expiredTaskKey(taskId: string): string {
  return `${DOWNLOAD_EXPIRED_KEY_PREFIX}${taskId}`;
}

export function serializeExpiredTask(record: ExpiredTaskRecord): string {
  return JSON.stringify(record);
}

export async function readExpiredTask(
  redis: Redis,
  taskId: string,
): Promise<ExpiredTaskRecord | null> {
  const raw = await redis.get(expiredTaskKey(taskId));
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as unknown;
    if (!isExpiredTaskRecord(record)) return null;
    return record;
  } catch {
    return null;
  }
}

export async function saveExpiredTask(
  redis: Redis,
  taskId: string,
  record: ExpiredTaskRecord,
): Promise<void> {
  await redis.set(
    expiredTaskKey(taskId),
    serializeExpiredTask(record),
    'EX',
    DOWNLOAD_TASK_RECORD_TTL_SECONDS,
  );
}

export function expiredTaskAuthorizationMatches(
  record: ExpiredTaskRecord,
  clientIp: string,
  tokenHash: string,
): boolean {
  return taskAuthorizationMatches(record.authorizationHash, clientIp, tokenHash);
}

function isExpiredTaskRecord(value: unknown): value is ExpiredTaskRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.authorizationHash === 'string' && typeof record.expiresAt === 'number';
}
