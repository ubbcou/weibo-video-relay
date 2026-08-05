import { randomBytes } from 'node:crypto';
import process from 'node:process';

import { Redis } from 'ioredis';

import {
  createRedisDownloadAccountingStore,
  parseOptionalPositiveNumber,
} from '@ifnet/download-accounting';
import { createStoragePressureInspector } from '@ifnet/download-accounting/storage-pressure';
import { createStructuredLogger } from '@ifnet/observability';

import { buildApp } from './app.js';
import { createBullDownloadTaskService } from './download/task-service.js';
import { createIdentityModule } from './identity/identity-module.js';
import { RedisIdentityRepository } from './identity/redis-repository.js';
import { createRedisSessionAttemptLimiter } from './identity/session-attempt-limiter.js';
import { createRedisPreviewProtectionStore } from './preview/preview-protection.js';
import { createProductionExternalServices } from './runtime/production-external-services.js';
import { createPrivilegedQuotaPolicy } from './runtime/privileged-quota.js';
import { createReadinessCheck } from './runtime/readiness.js';

const host = process.env.HOST ?? '0.0.0.0';
const port = Number(process.env.PORT ?? '3000');
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const downloadsDirectory = process.env.DOWNLOAD_DIR ?? './data/downloads';
const heartbeatKey = process.env.WORKER_HEARTBEAT_KEY ?? 'worker:heartbeat';
const heartbeatMaxAgeMs = Number(process.env.WORKER_HEARTBEAT_MAX_AGE_MS ?? '15000');
const previewTokenSecret =
  process.env.PREVIEW_TOKEN_SECRET || randomBytes(32).toString('base64url');
const visitorSubjectSecret =
  process.env.VISITOR_SUBJECT_SECRET || randomBytes(32).toString('base64url');
const privilegedQuota = createPrivilegedQuotaPolicy(process.env);
const observability = createStructuredLogger({ service: 'api' });

const redis = new Redis(redisUrl, {
  connectTimeout: 2_000,
  maxRetriesPerRequest: 1,
});
redis.on('error', (error) => {
  observability.error('redis.connection_error', {
    errorCode: 'code' in error && typeof error.code === 'string' ? error.code : 'unknown',
    errorName: error.name,
  });
});
const externalServices = createProductionExternalServices();
const storagePressure = createStoragePressureInspector(downloadsDirectory, externalServices.now, {
  pauseUsedPercent: parseOptionalPositiveNumber(process.env.DISK_PAUSE_USED_PERCENT),
  rejectUsedPercent: parseOptionalPositiveNumber(process.env.DISK_REJECT_USED_PERCENT),
});
const accounting = createRedisDownloadAccountingStore(redis, 'download-accounting');
const downloadTasks = createBullDownloadTaskService(redis, {
  accounting,
  downloadsDirectory,
  now: externalServices.now,
  observability,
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
  identity: createIdentityModule(new RedisIdentityRepository(redis), {
    visitorSubjectSecret,
  }),
  downloadTasks,
  logIpSecret: previewTokenSecret,
  observability,
  previewProtection: createRedisPreviewProtectionStore(redis, 'preview-protection'),
  previewTokenSecret,
  quotaPolicy: privilegedQuota,
  sessionAttemptLimiter: createRedisSessionAttemptLimiter(redis),
  visitorSubjectSecret,
});

async function shutdown(signal: string): Promise<void> {
  observability.info('api.shutting_down', { signal });
  await app.close();
  await redis.quit();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ host, port });
  observability.info('api.started', { port });
} catch (error) {
  observability.error('api.start_failed', {
    errorName: error instanceof Error ? error.name : 'unknown',
  });
  redis.disconnect();
  process.exit(1);
}
