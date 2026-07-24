import type { Redis } from 'ioredis';

export interface HeartbeatOptions {
  key: string;
  now?: () => number;
  redis: Redis;
  ttlMs: number;
}

export async function writeHeartbeat(options: HeartbeatOptions): Promise<void> {
  const now = options.now ?? Date.now;
  await options.redis.set(options.key, String(now()), 'PX', options.ttlMs);
}
