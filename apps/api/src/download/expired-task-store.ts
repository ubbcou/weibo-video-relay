import type { Redis } from 'ioredis';

import { DOWNLOAD_EXPIRED_KEY_PREFIX } from '@ifnet/contracts';

import {
  parseStoredTaskAuthorization,
  taskAuthorizationMatches,
  type PresentedTaskAuthorization,
  type StoredTaskAuthorization,
} from './task-authorization.js';

export const DOWNLOAD_TASK_RECORD_TTL_SECONDS = 2 * 24 * 60 * 60;

export interface ExpiredTaskRecord extends StoredTaskAuthorization {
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
    if (typeof record !== 'object' || record === null) return null;
    const expiresAt = (record as Record<string, unknown>).expiresAt;
    const authorization = parseStoredTaskAuthorization(record);
    if (!authorization || typeof expiresAt !== 'number') return null;
    return { ...authorization, expiresAt };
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
  authorization: PresentedTaskAuthorization,
): boolean {
  return taskAuthorizationMatches(record, authorization);
}
