import process from 'node:process';

import { Redis } from 'ioredis';

import { DOWNLOAD_QUEUE_NAME } from '@ifnet/contracts';

import { writeHeartbeat } from './heartbeat.js';
import { createDownloadWorker } from './download-worker.js';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const heartbeatKey = process.env.WORKER_HEARTBEAT_KEY ?? 'worker:heartbeat';
const heartbeatIntervalMs = Number(process.env.WORKER_HEARTBEAT_INTERVAL_MS ?? '5000');
const heartbeatTtlMs = Number(process.env.WORKER_HEARTBEAT_TTL_MS ?? '15000');
const downloadsDirectory = process.env.DOWNLOAD_DIR ?? './data/downloads';
const ytDlpPath = process.env.YT_DLP_PATH ?? 'yt-dlp';
const ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';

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
const downloadWorker = await createDownloadWorker({
  downloadsDirectory,
  ffmpegPath,
  queueName: DOWNLOAD_QUEUE_NAME,
  redis,
  ytDlpPath,
});
const heartbeatTimer = setInterval(() => {
  void heartbeat().catch((error: unknown) => {
    console.error('worker heartbeat failed', error instanceof Error ? error.message : 'unknown');
  });
}, heartbeatIntervalMs);

async function shutdown(): Promise<void> {
  clearInterval(heartbeatTimer);
  await downloadWorker.close();
  await redis.del(heartbeatKey);
  await redis.quit();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());

console.log('worker heartbeat started');
