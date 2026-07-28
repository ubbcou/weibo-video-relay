import { randomBytes } from 'node:crypto';
import process from 'node:process';

import { Redis } from 'ioredis';

import {
  createRedisDownloadAccountingStore,
  parseOptionalPositiveNumber,
} from '@ifnet/download-accounting';
import { createStoragePressureInspector } from '@ifnet/download-accounting/storage-pressure';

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
const storagePressure = createStoragePressureInspector(downloadsDirectory, externalServices.now, {
  pauseUsedPercent: parseOptionalPositiveNumber(process.env.DISK_PAUSE_USED_PERCENT),
  rejectUsedPercent: parseOptionalPositiveNumber(process.env.DISK_REJECT_USED_PERCENT),
});
const accounting = createRedisDownloadAccountingStore(redis);
const downloadTasks = createBullDownloadTaskService(redis, {
  accounting,
  downloadsDirectory,
  now: externalServices.now,
  storagePressure,
});
const app = buildApp({
  checkReadiness: createReadinessCheck({
    downloadsDirectory,
    getStorageCapacity: (measuredDirectoryBytes) =>
      accounting.getStorageCapacity(measuredDirectoryBytes),
    heartbeatKey,
    heartbeatMaxAgeMs,
    redis,
    storagePressure,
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
