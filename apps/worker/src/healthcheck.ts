import process from 'node:process';

import { Redis } from 'ioredis';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
  connectTimeout: 2_000,
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});
const heartbeatKey = process.env.WORKER_HEARTBEAT_KEY ?? 'worker:heartbeat';

try {
  await redis.connect();
  const heartbeat = await redis.get(heartbeatKey);
  process.exitCode = heartbeat === null ? 1 : 0;
} catch {
  process.exitCode = 1;
} finally {
  redis.disconnect();
}
