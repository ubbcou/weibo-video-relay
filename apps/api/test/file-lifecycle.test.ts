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
  it('discards expired legacy jobs without creating an authorization marker or blocking cleanup', async () => {
    const downloadsDirectory = await mkdtemp(join(tmpdir(), 'ifnet-legacy-lifecycle-'));
    temporaryDirectories.push(downloadsDirectory);
    const taskId = '250dd3e5-2587-42d7-8df8-181d7115a121';
    const remove = vi.fn();
    const legacyJob = {
      data: {
        clientIp: '203.0.113.50',
        preview: { formatId: 'legacy-format', videoId: 'legacy-video' },
        taskId,
        tokenHash: 'legacy-token-hash',
      },
      remove,
      returnvalue: {
        expiresAt: Date.now() - 1,
        fileName: 'legacy.mp4',
        fileSize: 6,
        storageTaskId: taskId,
      },
    };
    const queue = {
      getActive: vi.fn().mockResolvedValue([]),
      getCompleted: vi.fn().mockResolvedValue([legacyJob]),
      getDelayed: vi.fn().mockResolvedValue([]),
      getFailed: vi.fn().mockResolvedValue([]),
      getWaiting: vi.fn().mockResolvedValue([]),
    } as unknown as DownloadQueue;
    const invalidateArtifact = vi.fn();
    const releaseStorage = vi.fn();
    const set = vi.fn();

    await reconcileDownloadFiles({
      accounting: { invalidateArtifact, releaseStorage },
      downloadsDirectory,
      now: Date.now(),
      queue,
      redis: { set } as never,
    });

    expect(set).not.toHaveBeenCalled();
    expect(invalidateArtifact).toHaveBeenCalledWith('legacy-video:legacy-format', taskId);
    expect(releaseStorage).toHaveBeenCalledWith(taskId);
    expect(remove).toHaveBeenCalledOnce();
  });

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
