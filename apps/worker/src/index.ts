import process from 'node:process';

import { Redis } from 'ioredis';

import { writeHeartbeat } from './heartbeat.js';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const heartbeatKey = process.env.WORKER_HEARTBEAT_KEY ?? 'worker:heartbeat';
const heartbeatIntervalMs = Number(process.env.WORKER_HEARTBEAT_INTERVAL_MS ?? '5000');
const heartbeatTtlMs = Number(process.env.WORKER_HEARTBEAT_TTL_MS ?? '15000');

const redis = new Redis(redisUrl, {
  connectTimeout: 2_000,
  maxRetriesPerRequest: null,
});

async function heartbeat(): Promise<void> {
  await writeHeartbeat({
    key: heartbeatKey,
    redis,
    ttlMs: heartbeatTtlMs,
  });
}

await heartbeat();
const heartbeatTimer = setInterval(() => {
  void heartbeat().catch((error: unknown) => {
    console.error('worker heartbeat failed', error instanceof Error ? error.message : 'unknown');
  });
}, heartbeatIntervalMs);

async function shutdown(): Promise<void> {
  clearInterval(heartbeatTimer);
  await redis.del(heartbeatKey);
  await redis.quit();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());

console.log('worker heartbeat started');
