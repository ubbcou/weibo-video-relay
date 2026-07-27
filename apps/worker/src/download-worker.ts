import { spawn } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import type { DownloadJobData, DownloadJobProgress, DownloadJobResult } from '@ifnet/contracts';

const FILE_RETENTION_MS = 30 * 60 * 1_000;
const TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface DownloadWorkerOptions {
  downloadsDirectory: string;
  ffmpegPath: string;
  queueName: string;
  redis: Redis;
  ytDlpPath: string;
}

export async function createDownloadWorker(options: DownloadWorkerOptions): Promise<{
  close: () => Promise<void>;
}> {
  const queue = new Queue<DownloadJobData, DownloadJobResult, 'download'>(options.queueName, {
    connection: options.redis,
  });
  await queue.setGlobalConcurrency(1);
  const worker = new Worker<DownloadJobData, DownloadJobResult, 'download'>(
    options.queueName,
    (job) => processDownload(job, options),
    { concurrency: 1, connection: options.redis },
  );
  worker.on('error', (error) => {
    console.error('download worker error', safeErrorMessage(error));
  });
  await worker.waitUntilReady();

  return {
    close: async () => {
      await worker.close();
      await queue.close();
    },
  };
}

async function processDownload(
  job: Job<DownloadJobData, DownloadJobResult, 'download'>,
  options: DownloadWorkerOptions,
): Promise<DownloadJobResult> {
  if (job.id !== job.data.taskId || !TASK_ID_PATTERN.test(job.data.taskId)) {
    throw new Error('Invalid task identifier');
  }

  const taskDirectory = resolve(options.downloadsDirectory, job.data.taskId);
  const sourcePath = resolve(taskDirectory, 'source.mp4');
  const outputPath = resolve(taskDirectory, 'video.mp4');
  await mkdir(taskDirectory, { recursive: false });

  try {
    await updateProgress(job, 'downloading', 0);
    await runProcess(options.ytDlpPath, [
      '--no-playlist',
      '--no-part',
      '--referer',
      job.data.preview.sourceUrl,
      '--output',
      sourcePath,
      '--',
      job.data.preview.mediaUrl,
    ]);
    const downloaded = await stat(sourcePath);

    await updateProgress(job, 'merging', downloaded.size);
    await runProcess(options.ffmpegPath, [
      '-nostdin',
      '-y',
      '-i',
      sourcePath,
      '-map',
      '0',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      outputPath,
    ]);
    await rm(sourcePath, { force: true });
    const output = await stat(outputPath);
    const completedAt = Date.now();
    return {
      completedAt,
      expiresAt: completedAt + FILE_RETENTION_MS,
      fileName: createSafeFileName(job.data.preview.title),
      fileSize: output.size,
    };
  } catch {
    await rm(taskDirectory, { force: true, recursive: true });
    throw new Error('Media process failed');
  }
}

async function updateProgress(
  job: Job<DownloadJobData, DownloadJobResult, 'download'>,
  status: DownloadJobProgress['status'],
  downloadedBytes: number,
): Promise<void> {
  await job.updateProgress({ downloadedBytes, status });
}

function runProcess(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolveProcess, rejectProcess) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: 'ignore',
    });
    child.once('error', () => rejectProcess(new Error('Media process failed to start')));
    child.once('close', (exitCode) => {
      if (exitCode === 0) resolveProcess();
      else rejectProcess(new Error('Media process exited unsuccessfully'));
    });
  });
}

function createSafeFileName(title: string): string {
  const normalized = title
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${normalized || 'weibo-video'}.mp4`;
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}
