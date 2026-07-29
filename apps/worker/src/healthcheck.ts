import process from 'node:process';

import { Redis } from 'ioredis';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
  connectTimeout: 2_000,
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});
const heartbeatKey = process.env.WORKER_HEARTBEAT_KEY ?? 'worker:heartbeat';
const heartbeatMaxAgeMs = Number(process.env.WORKER_HEARTBEAT_MAX_AGE_MS ?? '15000');
const terminateUnhealthy = process.argv.includes('--terminate-unhealthy');
let redisAvailable = false;
let healthy = false;

try {
  await redis.connect();
  const heartbeat = await redis.get(heartbeatKey);
  redisAvailable = true;
  const heartbeatAt = heartbeat === null ? Number.NaN : Number(heartbeat);
  healthy = Number.isFinite(heartbeatAt) && Date.now() - heartbeatAt <= heartbeatMaxAgeMs;
} catch {
  healthy = false;
} finally {
  redis.disconnect();
}

if (!healthy && redisAvailable && terminateUnhealthy) {
  try {
    process.kill(1, 'SIGTERM');
  } catch {
    // Docker still records the failed health check if PID 1 is already gone.
  }
}
process.exitCode = healthy ? 0 : 1;
