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

  it('shares quotas, resolution capacity, and preview cache across API instances', async () => {
    let now = Date.UTC(2026, 6, 24, 8);
    const pendingInspections: Array<() => void> = [];
    let inspectionAttempts = 0;
    const successfulInspection = {
      durationSeconds: 95,
      formats: [
        {
          container: 'mp4',
          estimatedBytes: 120 * 1024 * 1024,
          formatId: 'mp4-1080p',
          height: 1080,
          mediaUrl: 'https://f.video.weibocdn.com/video.mp4',
          width: 1920,
        },
      ],
      thumbnailUrl: 'https://wx1.sinaimg.cn/cover.jpg',
      title: '测试视频',
      videoId: '5054085358092320',
    };
    const inspectVideo = vi.fn(() => {
      inspectionAttempts += 1;
      if (inspectionAttempts > 2) return Promise.resolve(successfulInspection);

      return new Promise<{
        durationSeconds: number;
        formats: readonly {
          container: string;
          estimatedBytes: number;
          formatId: string;
          height: number;
          mediaUrl: string;
          width: number;
        }[];
        thumbnailUrl: string;
        title: string;
        videoId: string;
      }>((resolve) => {
        pendingInspections.push(() => resolve(successfulInspection));
      });
    });
    const externalServices = {
      inspectVideo,
      now: vi.fn(() => now),
      requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
      resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
      runDownload: vi.fn(async () => ({ exitCode: 0 })),
      runMerge: vi.fn(async () => ({ exitCode: 0 })),
    };
    const harness = await createHttpHarness({ externalServices });
    harnesses.push(harness);
    const secondApp = await harness.createApi(externalServices);

    const quotaResponses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 === 0 ? harness.app : secondApp).inject({
          method: 'POST',
          payload: { url: 'not a URL' },
          remoteAddress: '203.0.113.10',
          url: '/api/previews',
        }),
      ),
    );
    expect(quotaResponses.filter((response) => response.statusCode !== 429)).toHaveLength(10);
    expect(quotaResponses.filter((response) => response.statusCode === 429)).toHaveLength(10);

    const resolve = (app: typeof harness.app, id: string) =>
      app
        .inject({
          method: 'POST',
          payload: { url: `https://weibo.com/tv/show/${id}` },
          remoteAddress: '203.0.113.20',
          url: '/api/previews',
        })
        .then((response) => response);
    const first = resolve(harness.app, '1034:first');
    const second = resolve(secondApp, '1034:second');
    await vi.waitFor(() => expect(inspectVideo).toHaveBeenCalledTimes(2));
    now += 20_000;
    const busy = await resolve(harness.app, '1034:third');
    expect(busy.statusCode).toBe(503);
    expect(busy.json()).toMatchObject({ error: { code: 'PREVIEW_CAPACITY' } });

    pendingInspections.splice(0).forEach((finish) => finish());
    await Promise.all([first, second]);

    const cached = await resolve(secondApp, '1034:first');
    expect(cached.statusCode).toBe(200);
    expect(inspectVideo).toHaveBeenCalledTimes(2);
  });
});
