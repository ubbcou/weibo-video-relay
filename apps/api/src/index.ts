import { randomBytes } from 'node:crypto';
import process from 'node:process';

import { Redis } from 'ioredis';

import { buildApp } from './app.js';
import { createBullDownloadTaskService } from './download/task-service.js';
import { createRedisPreviewProtectionStore } from './preview/preview-protection.js';
import { createProductionExternalServices } from './runtime/production-external-services.js';
import { createReadinessCheck } from './runtime/readiness.js';

const host = process.env.HOST ?? '0.0.0.0';
const port = Number(process.env.PORT ?? '3000');
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const downloadsDirectory = process.env.DOWNLOAD_DIR ?? './data/downloads';
const heartbeatKey = process.env.WORKER_HEARTBEAT_KEY ?? 'worker:heartbeat';
const heartbeatMaxAgeMs = Number(process.env.WORKER_HEARTBEAT_MAX_AGE_MS ?? '15000');
const previewTokenSecret =
  process.env.PREVIEW_TOKEN_SECRET || randomBytes(32).toString('base64url');

const redis = new Redis(redisUrl, {
  connectTimeout: 2_000,
  maxRetriesPerRequest: 1,
});
const externalServices = createProductionExternalServices();
const downloadTasks = createBullDownloadTaskService(redis, {
  downloadsDirectory,
  now: externalServices.now,
});
const app = buildApp({
  checkReadiness: createReadinessCheck({
    downloadsDirectory,
    heartbeatKey,
    heartbeatMaxAgeMs,
    redis,
  }),
  externalServices,
  downloadTasks,
  logger: true,
  previewProtection: createRedisPreviewProtectionStore(redis),
  previewTokenSecret,
});

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down API');
  await app.close();
  await redis.quit();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ host, port });
} catch (error) {
  app.log.error(error, 'failed to start API');
  redis.disconnect();
  process.exit(1);
}
