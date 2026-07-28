import { readdir, stat, statfs } from 'node:fs/promises';
import { resolve } from 'node:path';

import { DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES } from './index.js';

export const DISK_REJECT_USED_PERCENT = 80;
export const DISK_PAUSE_USED_PERCENT = 90;

export type StoragePressureLevel = 'normal' | 'rejecting' | 'paused';

export interface StoragePressureSnapshot {
  checkedAt: number;
  directoryBytes: number;
  hostUsedPercent: number;
  level: StoragePressureLevel;
}

export type StoragePressureInspector = () => Promise<StoragePressureSnapshot>;

export interface StoragePressureThresholds {
  pauseUsedPercent?: number;
  rejectUsedPercent?: number;
}

export function createStoragePressureInspector(
  downloadsDirectory: string,
  now: () => number = Date.now,
  thresholds: StoragePressureThresholds = {},
): StoragePressureInspector {
  let current: Promise<StoragePressureSnapshot> | undefined;
  return () => {
    if (current) return current;
    current = inspectStoragePressure(downloadsDirectory, now(), thresholds).finally(() => {
      current = undefined;
    });
    return current;
  };
}

export async function inspectStoragePressure(
  downloadsDirectory: string,
  checkedAt: number,
  thresholds: StoragePressureThresholds = {},
): Promise<StoragePressureSnapshot> {
  const [filesystem, directoryBytes] = await Promise.all([
    statfs(downloadsDirectory),
    measureDirectoryTreeBytes(downloadsDirectory),
  ]);
  const hostUsedPercent =
    filesystem.blocks <= 0
      ? 100
      : ((filesystem.blocks - filesystem.bavail) / filesystem.blocks) * 100;
  const level = pressureLevel(hostUsedPercent, directoryBytes, thresholds);
  return { checkedAt, directoryBytes, hostUsedPercent, level };
}

export function pressureLevel(
  hostUsedPercent: number,
  directoryBytes: number,
  thresholds: StoragePressureThresholds = {},
): StoragePressureLevel {
  const pauseUsedPercent = thresholds.pauseUsedPercent ?? DISK_PAUSE_USED_PERCENT;
  const rejectUsedPercent = thresholds.rejectUsedPercent ?? DISK_REJECT_USED_PERCENT;
  if (
    hostUsedPercent >= pauseUsedPercent ||
    directoryBytes >= DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES
  ) {
    return 'paused';
  }
  if (hostUsedPercent >= rejectUsedPercent) return 'rejecting';
  return 'normal';
}

async function measureDirectoryTreeBytes(directory: string): Promise<number> {
  const entries = await readdir(directory, { withFileTypes: true });
  const sizes = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) return measureDirectoryTreeBytes(path);
      if (!entry.isFile()) return 0;
      return (await stat(path)).size;
    }),
  );
  return sizes.reduce((total, size) => total + size, 0);
}
