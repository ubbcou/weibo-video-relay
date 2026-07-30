import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { reconcileDownloadFiles, type DownloadQueue } from '../src/download/file-lifecycle.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe('download file lifecycle', () => {
  it('rechecks a directory before deletion when its job becomes active after the queue snapshot', async () => {
    const downloadsDirectory = await mkdtemp(join(tmpdir(), 'ifnet-lifecycle-race-'));
    temporaryDirectories.push(downloadsDirectory);
    const taskId = '4be32f06-8e22-4c3b-9cc5-bfd2e80b1bcb';
    const taskDirectory = join(downloadsDirectory, taskId);
    await mkdir(taskDirectory);
    await writeFile(join(taskDirectory, 'video.mp4'), 'active download');

    const queue = {
      getActive: vi.fn().mockResolvedValue([]),
      getCompleted: vi.fn().mockResolvedValue([]),
      getDelayed: vi.fn().mockResolvedValue([]),
      getFailed: vi.fn().mockResolvedValue([]),
      getJob: vi.fn().mockResolvedValue({ getState: vi.fn().mockResolvedValue('active') }),
      getWaiting: vi.fn().mockResolvedValue([]),
    } as unknown as DownloadQueue;

    await reconcileDownloadFiles({
      accounting: { invalidateArtifact: vi.fn(), releaseStorage: vi.fn() },
      downloadsDirectory,
      now: Date.now(),
      queue,
      redis: { set: vi.fn() } as never,
    });

    await expect(access(taskDirectory)).resolves.toBeUndefined();
    expect(queue.getJob).toHaveBeenCalledWith(taskId);
  });
});
