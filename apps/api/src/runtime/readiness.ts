import { access, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';

import type { ReadyHealthResponse } from '@ifnet/contracts';
import {
  getDownloadStorageCapacity,
  type DownloadStorageCapacity,
} from '@ifnet/download-accounting';
import {
  createStoragePressureInspector,
  type StoragePressureInspector,
} from '@ifnet/download-accounting/storage-pressure';

export interface ReadinessRedis {
  get: (key: string) => Promise<string | null>;
  ping: () => Promise<string>;
}

export interface ReadinessOptions {
  downloadsDirectory: string;
  heartbeatKey: string;
  heartbeatMaxAgeMs: number;
  getStorageCapacity?: (measuredDirectoryBytes: number) => Promise<DownloadStorageCapacity>;
  now?: () => number;
  redis: ReadinessRedis;
  storagePressure?: StoragePressureInspector;
}

type Checks = ReadyHealthResponse['checks'];

export function createReadinessCheck(options: ReadinessOptions): () => Promise<Checks> {
  const now = options.now ?? Date.now;
  const storagePressure =
    options.storagePressure ?? createStoragePressureInspector(options.downloadsDirectory, now);

  return async () => {
    const [redis, downloads, disk, worker] = await Promise.all([
      checkRedis(options.redis),
      checkDownloads(options.downloadsDirectory),
      checkDisk(
        storagePressure,
        options.getStorageCapacity ??
          (async (measuredDirectoryBytes) =>
            getDownloadStorageCapacity({
              measuredDirectoryBytes,
              reservedBytes: 0,
              storedBytes: 0,
            })),
      ),
      checkWorker(options.redis, options.heartbeatKey, options.heartbeatMaxAgeMs, now),
    ]);

    return { disk, downloads, redis, worker };
  };
}

async function checkRedis(redis: ReadinessRedis): Promise<Checks['redis']> {
  try {
    await redis.ping();
    return { status: 'ok' };
  } catch {
    return { status: 'unavailable', message: 'Redis is unavailable' };
  }
}

async function checkDownloads(downloadsDirectory: string): Promise<Checks['downloads']> {
  try {
    await mkdir(downloadsDirectory, { recursive: true });
    await access(downloadsDirectory, constants.R_OK | constants.W_OK);
    return { status: 'ok' };
  } catch {
    return { status: 'unavailable', message: 'Download directory is unavailable' };
  }
}

async function checkDisk(
  storagePressure: StoragePressureInspector,
  getStorageCapacity: (measuredDirectoryBytes: number) => Promise<DownloadStorageCapacity>,
): Promise<Checks['disk']> {
  try {
    const pressure = await storagePressure();
    const capacity = await getStorageCapacity(pressure.directoryBytes);
    if (pressure.level !== 'normal' || capacity.full) {
      return { status: 'unavailable', message: 'Disk admission is degraded' };
    }
    return { status: 'ok' };
  } catch {
    return { status: 'unavailable', message: 'Disk state is unavailable' };
  }
}

async function checkWorker(
  redis: ReadinessRedis,
  heartbeatKey: string,
  heartbeatMaxAgeMs: number,
  now: () => number,
): Promise<Checks['worker']> {
  try {
    const heartbeat = await redis.get(heartbeatKey);
    const heartbeatAt = heartbeat === null ? Number.NaN : Number(heartbeat);
    const fresh = Number.isFinite(heartbeatAt) && now() - heartbeatAt <= heartbeatMaxAgeMs;

    return fresh
      ? { status: 'ok' }
      : { status: 'unavailable', message: 'Worker heartbeat is stale' };
  } catch {
    return { status: 'unavailable', message: 'Worker heartbeat is unavailable' };
  }
}
