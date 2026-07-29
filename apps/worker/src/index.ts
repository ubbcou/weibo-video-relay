import process from 'node:process';

import { Redis } from 'ioredis';

import { DOWNLOAD_QUEUE_NAME } from '@ifnet/contracts';
import { parseOptionalPositiveNumber } from '@ifnet/download-accounting';
import { createStoragePressureInspector } from '@ifnet/download-accounting/storage-pressure';
import { createStructuredLogger } from '@ifnet/observability';

import { writeHeartbeat } from './heartbeat.js';
import { createDownloadWorker } from './download-worker.js';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const heartbeatKey = process.env.WORKER_HEARTBEAT_KEY ?? 'worker:heartbeat';
const heartbeatIntervalMs = Number(process.env.WORKER_HEARTBEAT_INTERVAL_MS ?? '5000');
const heartbeatTtlMs = Number(process.env.WORKER_HEARTBEAT_TTL_MS ?? '15000');
const downloadsDirectory = process.env.DOWNLOAD_DIR ?? './data/downloads';
const ytDlpPath = process.env.YT_DLP_PATH ?? 'yt-dlp';
const ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';
const lockDurationMs = optionalNumber('WORKER_LOCK_DURATION_MS');
const maxStalledCount = optionalNumber('WORKER_MAX_STALLED_COUNT');
const stalledIntervalMs = optionalNumber('WORKER_STALLED_INTERVAL_MS');
const taskTimeoutMs = parseOptionalPositiveNumber(process.env.WORKER_TASK_TIMEOUT_MS);
const pressureCheckIntervalMs = parseOptionalPositiveNumber(
  process.env.STORAGE_PRESSURE_CHECK_INTERVAL_MS,
);
const processRegistrationDelayMs = parseOptionalPositiveNumber(
  process.env.WORKER_PROCESS_REGISTRATION_DELAY_MS,
);
const rejectUsedPercent = parseOptionalPositiveNumber(process.env.DISK_REJECT_USED_PERCENT);
const pauseUsedPercent = parseOptionalPositiveNumber(process.env.DISK_PAUSE_USED_PERCENT);
const observability = createStructuredLogger({ service: 'worker' });

const redis = new Redis(redisUrl, {
  connectTimeout: 2_000,
  maxRetriesPerRequest: null,
});
redis.on('error', (error) => {
  observability.error('redis.connection_error', {
    errorCode: 'code' in error && typeof error.code === 'string' ? error.code : 'unknown',
    errorName: error.name,
  });
});

async function heartbeat(): Promise<void> {
  await writeHeartbeat({
    key: heartbeatKey,
    redis,
    ttlMs: heartbeatTtlMs,
  });
}

await heartbeat();
const downloadWorker = await createDownloadWorker({
  downloadsDirectory,
  ffmpegPath,
  lockDurationMs,
  maxStalledCount,
  observability,
  pressureCheckIntervalMs,
  processRegistrationDelayMs,
  queueName: DOWNLOAD_QUEUE_NAME,
  redis,
  stalledIntervalMs,
  storagePressure: createStoragePressureInspector(downloadsDirectory, Date.now, {
    pauseUsedPercent,
    rejectUsedPercent,
  }),
  taskTimeoutMs,
  ytDlpPath,
});
const heartbeatTimer = setInterval(() => {
  void heartbeat().catch((error: unknown) => {
    observability.error('worker.heartbeat_failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  });
}, heartbeatIntervalMs);

async function shutdown(): Promise<void> {
  observability.info('worker.shutting_down');
  clearInterval(heartbeatTimer);
  await downloadWorker.close();
  await redis.del(heartbeatKey);
  await redis.quit();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());

observability.info('worker.started');

function optionalNumber(name: string): number | undefined {
  const value = process.env[name];
  return value === undefined ? undefined : Number(value);
}
