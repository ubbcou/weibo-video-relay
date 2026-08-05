import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';

import {
  createRedisDownloadAccountingStore,
  type DownloadAccountingStore,
} from '@ifnet/download-accounting';
import type { StoragePressureInspector } from '@ifnet/download-accounting/storage-pressure';
import type { StructuredLogger } from '@ifnet/observability';

import { buildApp } from '../../src/app.js';
import { createBullDownloadTaskService } from '../../src/download/task-service.js';
import type { IdentityModule } from '../../src/identity/identity-module.js';
import { createRedisPreviewProtectionStore } from '../../src/preview/preview-protection.js';
import type { ExternalServices } from '../../src/runtime/external-services.js';
import type { QuotaPolicy } from '../../src/runtime/privileged-quota.js';
import { createReadinessCheck } from '../../src/runtime/readiness.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url));

export interface HttpHarnessOptions {
  cleanupIntervalMs?: number;
  createDownloadAccounting?: (redis: Redis) => DownloadAccountingStore;
  createIdentity?: (redis: Redis) => IdentityModule;
  externalServices: ExternalServices;
  identity?: IdentityModule;
  observability?: StructuredLogger;
  pressureCheckIntervalMs?: number;
  quotaPolicy?: QuotaPolicy;
  redisPersistence?: boolean;
  storagePressure?: StoragePressureInspector;
  workerEnvironment?: Readonly<Record<string, string>>;
}

export interface HttpHarness {
  app: FastifyInstance;
  close: () => Promise<void>;
  crashWorker: () => Promise<void>;
  createApi: (externalServices: ExternalServices) => Promise<FastifyInstance>;
  downloadsDirectory: string;
  externalServices: ExternalServices;
  redisUrl: string;
  readWorkerStderr: () => string;
  restartRedis: () => Promise<void>;
  restartWorker: () => Promise<void>;
  workerPid: number;
}

async function startRedis(containerName: string, persistence: boolean): Promise<string> {
  const port = persistence ? await findAvailablePort() : undefined;
  const arguments_ = [
    'run',
    '--detach',
    ...(persistence ? [] : ['--rm']),
    '--name',
    containerName,
    '--publish',
    persistence ? `127.0.0.1:${port}:6379` : '127.0.0.1::6379',
    'redis:7.4-alpine',
    ...(persistence ? ['redis-server', '--appendonly', 'yes', '--appendfsync', 'everysec'] : []),
  ];
  await execFileAsync('docker', arguments_);
  await waitForRedisContainer(containerName);
  if (port !== undefined) return `redis://127.0.0.1:${port}`;
  const { stdout } = await execFileAsync('docker', ['port', containerName, '6379/tcp']);
  const match = stdout.trim().match(/127\.0\.0\.1:(\d+)/);
  if (!match?.[1]) throw new Error('Docker did not publish the Redis test port');
  return `redis://127.0.0.1:${match[1]}`;
}

async function waitForRedisContainer(containerName: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const { stdout } = await execFileAsync('docker', [
        'exec',
        containerName,
        'redis-cli',
        'ping',
      ]);
      if (stdout.trim() === 'PONG') return;
    } catch {
      await delay(25);
    }
  }
  throw new Error('Timed out waiting for the Redis test container');
}

async function findAvailablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === 'string')
    throw new Error('Could not allocate Redis test port');
  return address.port;
}

function startWorker(
  redisUrl: string,
  heartbeatKey: string,
  downloadsDirectory: string,
  workerEnvironment: Readonly<Record<string, string>> = {},
  onStderr?: (chunk: string) => void,
): ChildProcess {
  const worker = spawn(process.execPath, [join(repositoryRoot, 'apps/worker/dist/index.js')], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      REDIS_URL: redisUrl,
      DOWNLOAD_DIR: downloadsDirectory,
      WORKER_HEARTBEAT_INTERVAL_MS: '100',
      WORKER_HEARTBEAT_KEY: heartbeatKey,
      WORKER_HEARTBEAT_TTL_MS: '5000',
      DISK_PAUSE_USED_PERCENT: '101',
      DISK_REJECT_USED_PERCENT: '101',
      ...workerEnvironment,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  worker.stderr?.setEncoding('utf8');
  worker.stderr?.on('data', (chunk: string) => onStderr?.(chunk));
  return worker;
}

async function waitForWorker(
  redis: Redis,
  heartbeatKey: string,
  worker: ChildProcess,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (worker.exitCode !== null)
      throw new Error(`Test worker exited with code ${worker.exitCode}`);
    if ((await redis.get(heartbeatKey)) !== null) return;
    await delay(25);
  }

  throw new Error('Timed out waiting for the test worker heartbeat');
}

async function stopWorker(worker: ChildProcess | undefined): Promise<void> {
  if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;

  const exited = once(worker, 'exit');
  worker.kill('SIGTERM');
  const timedOut = delay(3_000).then(() => false);

  if ((await Promise.race([exited.then(() => true), timedOut])) === false) {
    worker.kill('SIGKILL');
    await exited;
  }
}

function isMissingContainerError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'stderr' in error &&
    String(error.stderr).includes('No such container')
  );
}

export async function createHttpHarness(options: HttpHarnessOptions): Promise<HttpHarness> {
  const downloadsDirectory = await mkdtemp(join(tmpdir(), 'ifnet-http-'));
  const containerName = `ifnet-http-${randomUUID()}`;
  const heartbeatKey = `worker:heartbeat:${randomUUID()}`;
  let app: FastifyInstance | undefined;
  let redis: Redis | undefined;
  let worker: ChildProcess | undefined;
  let workerStderr = '';
  let closed = false;
  let closing: Promise<void> | undefined;
  const additionalApps: FastifyInstance[] = [];
  const additionalRedisClients: Redis[] = [];
  const storagePressure: StoragePressureInspector =
    options.storagePressure ??
    (async () => ({
      checkedAt: options.externalServices.now(),
      directoryBytes: 0,
      hostUsedPercent: 10,
      level: 'normal',
    }));

  const buildHarnessApp = (client: Redis, externalServices: ExternalServices): FastifyInstance => {
    const accounting =
      options.createDownloadAccounting?.(client) ?? createRedisDownloadAccountingStore(client);
    return buildApp({
      checkReadiness: createReadinessCheck({
        downloadsDirectory,
        getStorageCapacity: (measuredDirectoryBytes) =>
          accounting.getStorageCapacity(measuredDirectoryBytes),
        heartbeatKey,
        heartbeatMaxAgeMs: 5_000,
        now: externalServices.now,
        redis: client,
        storagePressure,
      }),
      externalServices,
      identity: options.createIdentity?.(client) ?? options.identity,
      observability: options.observability,
      downloadTasks: createBullDownloadTaskService(client, {
        accounting,
        cleanupIntervalMs: options.cleanupIntervalMs,
        downloadsDirectory,
        now: externalServices.now,
        observability: options.observability,
        pressureCheckIntervalMs: options.pressureCheckIntervalMs,
        storagePressure,
      }),
      previewProtection: createRedisPreviewProtectionStore(client),
      previewTokenSecret: 'test-preview-token-secret',
      quotaPolicy: options.quotaPolicy,
    });
  };

  async function cleanUp(): Promise<void> {
    const failures: unknown[] = [];
    const attempt = async (action: () => Promise<unknown>): Promise<void> => {
      try {
        await action();
      } catch (error) {
        if (error instanceof Error && error.message === 'Connection is closed.') return;
        failures.push(error);
      }
    };

    await attempt(async () => app?.close());
    await Promise.all(
      additionalApps.splice(0).map((additionalApp) => attempt(() => additionalApp.close())),
    );
    await attempt(async () => stopWorker(worker));
    if (options.redisPersistence) {
      if (redis) await attempt(() => closeRedis(redis!));
      await Promise.all(
        additionalRedisClients.splice(0).map((client) => attempt(() => closeRedis(client))),
      );
    } else {
      redis?.disconnect();
      additionalRedisClients.splice(0).forEach((client) => client.disconnect());
    }
    await attempt(async () => {
      try {
        await execFileAsync('docker', ['rm', '--force', containerName]);
      } catch (error) {
        if (!isMissingContainerError(error)) throw error;
      }
    });
    await attempt(async () => rm(downloadsDirectory, { force: true, recursive: true }));

    if (failures.length > 0) throw failures[0];
    closed = true;
  }

  async function close(): Promise<void> {
    if (closed) return;
    if (closing) return closing;

    closing = cleanUp().finally(() => {
      closing = undefined;
    });
    return closing;
  }

  try {
    const redisUrl = await startRedis(containerName, options.redisPersistence ?? false);
    redis = new Redis(redisUrl, {
      connectTimeout: 1_000,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      retryStrategy: options.redisPersistence
        ? (attempt) => Math.min(attempt * 20, 200)
        : (attempt) => (attempt < 50 ? 20 : null),
    });
    await redis.connect();
    redis.on('error', () => undefined);
    await redis.ping();

    const createApi = async (externalServices: ExternalServices): Promise<FastifyInstance> => {
      const client = new Redis(redisUrl, {
        connectTimeout: 1_000,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
      });
      await client.connect();
      client.on('error', () => undefined);
      additionalRedisClients.push(client);
      const additionalApp = buildHarnessApp(client, externalServices);
      await additionalApp.ready();
      additionalApps.push(additionalApp);
      return additionalApp;
    };

    worker = startWorker(
      redisUrl,
      heartbeatKey,
      downloadsDirectory,
      options.workerEnvironment,
      (chunk) => {
        workerStderr += chunk;
      },
    );
    await waitForWorker(redis, heartbeatKey, worker);

    app = buildHarnessApp(redis, options.externalServices);

    if (worker.pid === undefined) throw new Error('Test worker did not start');

    const crashWorker = async (): Promise<void> => {
      if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
      const exited = once(worker, 'exit');
      worker.kill('SIGKILL');
      await exited;
      await redis!.del(heartbeatKey);
    };

    const restartWorker = async (): Promise<void> => {
      await stopWorker(worker);
      await redis!.del(heartbeatKey);
      worker = startWorker(
        redisUrl,
        heartbeatKey,
        downloadsDirectory,
        options.workerEnvironment,
        (chunk) => {
          workerStderr += chunk;
        },
      );
      await waitForWorker(redis!, heartbeatKey, worker);
    };

    const restartRedis = async (): Promise<void> => {
      if (!options.redisPersistence) throw new Error('Redis persistence is not enabled');
      await execFileAsync('docker', ['restart', containerName]);
      let containerReady = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          const { stdout } = await execFileAsync('docker', [
            'exec',
            containerName,
            'redis-cli',
            'ping',
          ]);
          if (stdout.trim() === 'PONG') {
            containerReady = true;
            break;
          }
        } catch {
          await delay(25);
        }
      }
      if (containerReady) {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          try {
            if ((await redis!.ping()) === 'PONG') {
              return;
            }
          } catch {
            await delay(25);
          }
        }
      }
      throw new Error('Timed out waiting for Redis AOF recovery');
    };

    return {
      app,
      close,
      crashWorker,
      createApi,
      downloadsDirectory,
      externalServices: options.externalServices,
      readWorkerStderr: () => workerStderr,
      restartRedis,
      redisUrl,
      restartWorker,
      workerPid: worker.pid,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

async function closeRedis(redis: Redis): Promise<void> {
  if (redis.status === 'ready') {
    await redis.quit();
    return;
  }
  redis.disconnect();
}
