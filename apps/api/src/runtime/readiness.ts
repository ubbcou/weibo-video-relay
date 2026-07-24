import { access, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';

import type { ReadyHealthResponse } from '@ifnet/contracts';

export interface ReadinessRedis {
  get: (key: string) => Promise<string | null>;
  ping: () => Promise<string>;
}

export interface ReadinessOptions {
  downloadsDirectory: string;
  heartbeatKey: string;
  heartbeatMaxAgeMs: number;
  now?: () => number;
  redis: ReadinessRedis;
}

type Checks = ReadyHealthResponse['checks'];

export function createReadinessCheck(options: ReadinessOptions): () => Promise<Checks> {
  const now = options.now ?? Date.now;

  return async () => {
    const [redis, storage, worker] = await Promise.all([
      checkRedis(options.redis),
      checkStorage(options.downloadsDirectory),
      checkWorker(options.redis, options.heartbeatKey, options.heartbeatMaxAgeMs, now),
    ]);

    return { redis, storage, worker };
  };
}

async function checkRedis(redis: ReadinessRedis): Promise<Checks['redis']> {
  try {
    await redis.ping();
    return { status: 'ok' };
  } catch {
    return { status: 'unavailable', message: 'Redis is unavailable' };
  }
}

async function checkStorage(downloadsDirectory: string): Promise<Checks['storage']> {
  try {
    await mkdir(downloadsDirectory, { recursive: true });
    await access(downloadsDirectory, constants.R_OK | constants.W_OK);
    return { status: 'ok' };
  } catch {
    return { status: 'unavailable', message: 'Download storage is unavailable' };
  }
}

async function checkWorker(
  redis: ReadinessRedis,
  heartbeatKey: string,
  heartbeatMaxAgeMs: number,
  now: () => number,
): Promise<Checks['worker']> {
  try {
    const heartbeat = await redis.get(heartbeatKey);
    const heartbeatAt = heartbeat === null ? Number.NaN : Number(heartbeat);
    const fresh = Number.isFinite(heartbeatAt) && now() - heartbeatAt <= heartbeatMaxAgeMs;

    return fresh
      ? { status: 'ok' }
      : { status: 'unavailable', message: 'Worker heartbeat is stale' };
  } catch {
    return { status: 'unavailable', message: 'Worker heartbeat is unavailable' };
  }
}
