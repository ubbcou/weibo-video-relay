import { access } from 'node:fs/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHttpHarness, type HttpHarness } from './support/http-harness.js';

const harnesses: HttpHarness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

describe('HTTP acceptance harness', () => {
  it('owns real Redis, Worker, temporary storage, and replaceable external operations', async () => {
    const now = vi.fn(() => Date.now());
    const resolveDns = vi.fn(async () => [{ address: '198.51.100.8', family: 4 as const }]);
    const requestPinnedHttp = vi.fn(async () => ({
      location: 'https://weibo.com/video',
      statusCode: 302,
    }));
    const inspectVideo = vi.fn(async () => ({
      durationSeconds: 1,
      formats: [],
      thumbnailUrl: '',
      title: '',
      videoId: '',
    }));
    const runDownload = vi.fn(async () => ({ exitCode: 0 }));
    const runMerge = vi.fn(async () => ({ exitCode: 0 }));
    const harness = await createHttpHarness({
      externalServices: {
        inspectVideo,
        now,
        requestPinnedHttp,
        resolveDns,
        runDownload,
        runMerge,
      },
    });
    harnesses.push(harness);

    await access(harness.downloadsDirectory);
    expect(harness.redisUrl).toMatch(/^redis:\/\/127\.0\.0\.1:\d+$/);
    expect(harness.workerPid).toBeGreaterThan(0);
    expect(harness.app.externalServices).toEqual({
      now,
      inspectVideo,
      requestPinnedHttp,
      resolveDns,
      runDownload,
      runMerge,
    });

    const response = await harness.app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      checks: {
        redis: { status: 'ok' },
        storage: { status: 'ok' },
        worker: { status: 'ok' },
      },
      status: 'ready',
    });

    const downloadsDirectory = harness.downloadsDirectory;
    await harness.close();
    await expect(access(downloadsDirectory)).rejects.toThrow();
  });
});
