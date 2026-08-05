import { describe, expect, it, vi } from 'vitest';

import { serializeExpiredTask } from '../src/download/expired-task-store.js';
import type { DownloadQueue } from '../src/download/file-lifecycle.js';
import type { ReusedTaskRecord } from '../src/download/reused-task-store.js';
import { createReusedTaskSnapshot } from '../src/download/task-snapshot.js';

describe('download task snapshot', () => {
  it('returns the expired marker when cleanup removes a reused source between lookup and state read', async () => {
    const sourceTaskId = 'source-task';
    const reusedTask: ReusedTaskRecord = {
      authorizationHash: 'authorization-hash',
      authorizationVersion: 2,
      cancelled: false,
      createdAt: 100,
      ownerSubject: 'visitor:owner',
      sourceTaskId,
      taskId: 'reused-task',
    };
    const expiresAt = 200;
    const queue = {
      getJob: vi.fn().mockResolvedValue({
        attemptsMade: 0,
        data: { taskId: sourceTaskId },
        getState: vi.fn().mockResolvedValue('unknown'),
        opts: { attempts: 3 },
        stalledCounter: 0,
      }),
      getWaiting: vi.fn().mockResolvedValue([]),
    } as unknown as DownloadQueue;
    const redis = {
      get: vi.fn().mockResolvedValue(
        serializeExpiredTask({
          authorizationHash: 'source-authorization-hash',
          authorizationVersion: 2,
          expiresAt,
          ownerSubject: 'visitor:source-owner',
        }),
      ),
    } as never;

    await expect(
      createReusedTaskSnapshot({ now: expiresAt, queue, redis, task: reusedTask }),
    ).resolves.toMatchObject({
      expiresAt: new Date(expiresAt).toISOString(),
      status: 'expired',
      taskId: reusedTask.taskId,
    });
  });
});
