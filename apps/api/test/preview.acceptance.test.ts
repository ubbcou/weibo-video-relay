import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../src/app.js';
import type { CachedPreview } from '../src/preview/create-preview.js';
import {
  createMemoryPreviewProtectionStore,
  type PreviewProtectionStore,
} from '../src/preview/preview-protection.js';
import type {
  ExternalServices,
  PinnedHttpRequest,
  PinnedHttpResponse,
} from '../src/runtime/external-services.js';
import { createWeiboInspector } from '../src/runtime/weibo-inspector.js';
import { createSuccessfulVideoInspection } from './support/video-inspection.js';

const apps: Array<ReturnType<typeof buildApp>> = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function createApp(
  overrides: Partial<ExternalServices> = {},
  previewProtection?: PreviewProtectionStore,
) {
  const externalServices: ExternalServices = {
    inspectVideo: vi.fn(async () => createSuccessfulVideoInspection()),
    now: vi.fn(() => Date.UTC(2026, 6, 24, 8)),
    requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
    resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
    runDownload: vi.fn(async () => ({ exitCode: 0 })),
    runMerge: vi.fn(async () => ({ exitCode: 0 })),
    ...overrides,
  };
  const app = buildApp({
    checkReadiness: async () => ({
      disk: { status: 'ok' },
      downloads: { status: 'ok' },
      redis: { status: 'ok' },
      worker: { status: 'ok' },
    }),
    externalServices,
    previewProtection,
    previewTokenSecret: 'test-preview-token-secret',
  });
  apps.push(app);
  return { app, externalServices };
}

interface UpstreamFormat {
  height: number;
  label: string;
  mime?: string;
  size: number | null;
  url: string;
  width: number;
}

interface WeiboUpstreamOptions {
  componentPlayInfo?: Record<string, unknown>;
  durationSeconds?: number;
  formats?: readonly UpstreamFormat[];
  requiresVisitorSession?: boolean;
  redirect?: (url: URL) => { location: string; statusCode: number } | undefined;
  statusResponse?: PinnedHttpResponse;
  title?: string;
  visitorSubp?: string;
}

function createWeiboUpstream(options: WeiboUpstreamOptions = {}) {
  const formats =
    options.formats ??
    ([
      {
        height: 1080,
        label: 'mp4-1080p',
        mime: 'video/mp4',
        size: 120 * 1024 * 1024,
        url: 'https://f.video.weibocdn.com/video.mp4',
        width: 1920,
      },
    ] satisfies readonly UpstreamFormat[]);

  return vi.fn(async (request: PinnedHttpRequest) => {
    const visitorLocation =
      'https://passport.weibo.com/visitor/visitor?entry=krvideo&url=https%3A%2F%2Fweibo.com%2Ftv%2Fshow';
    if (request.url.hostname === 'passport.weibo.com') {
      if (request.method === 'GET' && request.url.pathname === '/visitor/visitor') {
        return {
          body: '<script>var request_id = "visitor-request"; var version = "20250916";</script>',
          statusCode: 200,
        };
      }
      if (request.method === 'POST' && request.url.pathname === '/visitor/genvisitor2') {
        return {
          body: `window.visitor_gray_callback && visitor_gray_callback(${JSON.stringify({
            data: { sub: 'visitor-sub', subp: options.visitorSubp ?? 'visitor-subp' },
            retcode: 20_000_000,
          })});`,
          statusCode: 200,
        };
      }
    }
    if (
      (request.method ?? 'HEAD') === 'HEAD' ||
      (request.method === 'GET' && request.url.pathname !== '/ajax/statuses/show')
    ) {
      if (options.requiresVisitorSession && request.url.hostname === 'weibo.com') {
        return { location: visitorLocation, statusCode: 302 };
      }
      return options.redirect?.(request.url) ?? { statusCode: 200 };
    }
    if (request.method === 'POST' && request.url.pathname === '/tv/api/component') {
      if (options.requiresVisitorSession && !request.headers?.cookie) {
        return { location: visitorLocation, statusCode: 302 };
      }
      return {
        body: JSON.stringify({
          data: {
            Component_Play_Playinfo: options.componentPlayInfo ?? {
              mid: '5054085358092320',
            },
          },
        }),
        statusCode: 200,
      };
    }
    if (request.method === 'GET' && request.url.pathname === '/ajax/statuses/show') {
      if (options.statusResponse) return options.statusResponse;
      if (options.requiresVisitorSession && !request.headers?.cookie) {
        return { location: visitorLocation, statusCode: 302 };
      }
      if (request.url.searchParams.get('id') !== '5054085358092320') {
        return { statusCode: 404 };
      }
      return {
        body: JSON.stringify({
          id: '5054085358092320',
          page_info: {
            media_info: {
              duration: options.durationSeconds ?? 95,
              playback_list: formats.map((format) => ({
                play_info: {
                  height: format.height,
                  label: format.label,
                  mime: format.mime ?? 'video/mp4',
                  size: format.size,
                  url: format.url,
                  width: format.width,
                },
              })),
              video_title: options.title ?? '测试视频',
            },
            page_pic: 'https://wx1.sinaimg.cn/cover.jpg',
          },
        }),
        statusCode: 200,
      };
    }
    return { statusCode: 404 };
  });
}

function createInspectorApp(
  options: {
    resolveDns?: ExternalServices['resolveDns'];
    upstream?: ReturnType<typeof createWeiboUpstream>;
  } = {},
) {
  const resolveDns =
    options.resolveDns ?? vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]);
  const requestPinnedHttp = options.upstream ?? createWeiboUpstream();
  return {
    ...createApp({
      inspectVideo: createWeiboInspector({ requestPinnedHttp, resolveDns }),
      requestPinnedHttp,
      resolveDns,
    }),
    requestPinnedHttp,
    resolveDns,
  };
}

function thumbnailCookie(response: {
  headers: Record<string, number | string | string[] | undefined>;
}): string {
  const setCookie = response.headers['set-cookie'];
  const value = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (typeof value !== 'string') {
    throw new Error('Preview response did not set a thumbnail cookie');
  }
  return value.split(';', 1)[0] ?? '';
}

function requestThumbnail(
  app: ReturnType<typeof buildApp>,
  preview: {
    headers: Record<string, number | string | string[] | undefined>;
    json: () => unknown;
  },
  clientIp?: string,
) {
  const body = preview.json() as { thumbnailUrl?: unknown };
  return app.inject({
    headers: {
      cookie: thumbnailCookie(preview),
      ...(clientIp ? { 'x-forwarded-for': clientIp } : {}),
    },
    method: 'GET',
    url: String(body.thumbnailUrl),
  });
}

describe('video preview HTTP API', () => {
  it('counts invalid requests and rejects the eleventh request in one minute', async () => {
    const { app } = createApp();

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const response = await app.inject({
        method: 'POST',
        payload: { url: 'not a URL' },
        url: '/api/previews',
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { code: 'INVALID_URL' },
        quota: {
          dailyRemaining: 20 - attempt,
          minuteRemaining: 10 - attempt,
          resetsAt: '2026-07-24T16:00:00.000Z',
        },
      });
    }

    const limited = await app.inject({
      method: 'POST',
      payload: { url: 'not a URL' },
      url: '/api/previews',
    });

    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
    expect(limited.json()).toEqual({
      error: {
        code: 'PREVIEW_MINUTE_LIMIT',
        message: '解析请求过于频繁，请稍后重试。',
        retryAfterSeconds: 60,
      },
      quota: {
        dailyRemaining: 10,
        minuteRemaining: 0,
        resetsAt: '2026-07-24T16:00:00.000Z',
      },
    });

    const otherVisitor = await app.inject({
      headers: { 'x-forwarded-for': '203.0.113.11' },
      method: 'POST',
      payload: { url: 'not a URL' },
      remoteAddress: '172.18.0.5',
      url: '/api/previews',
    });
    expect(otherVisitor.statusCode).toBe(400);
    expect(otherVisitor.json()).toMatchObject({
      quota: { dailyRemaining: 19, minuteRemaining: 9 },
    });
  });

  it('resets the minute window and the daily quota at midnight in Asia/Shanghai', async () => {
    let now = Date.UTC(2026, 6, 24, 8);
    const { app } = createApp({ now: () => now });
    const request = () =>
      app.inject({
        method: 'POST',
        payload: { url: 'not a URL' },
        url: '/api/previews',
      });

    for (let attempt = 0; attempt < 10; attempt += 1) await request();
    now += 60_000;
    for (let attempt = 0; attempt < 10; attempt += 1) await request();
    now += 60_000;

    const dailyLimited = await request();
    expect(dailyLimited.statusCode).toBe(429);
    expect(dailyLimited.headers['retry-after']).toBe(String(7 * 60 * 60 + 58 * 60));
    expect(dailyLimited.json()).toEqual({
      error: {
        code: 'PREVIEW_DAILY_LIMIT',
        message: '今天的解析次数已用完，请在额度重置后重试。',
        retryAfterSeconds: 7 * 60 * 60 + 58 * 60,
      },
      quota: {
        dailyRemaining: 0,
        minuteRemaining: 10,
        resetsAt: '2026-07-24T16:00:00.000Z',
      },
    });

    now = Date.UTC(2026, 6, 24, 16);
    const afterMidnight = await request();
    expect(afterMidnight.statusCode).toBe(400);
    expect(afterMidnight.json()).toMatchObject({
      quota: {
        dailyRemaining: 19,
        minuteRemaining: 9,
        resetsAt: '2026-07-25T16:00:00.000Z',
      },
    });
  });

  it('limits visitors independently behind the trusted reverse proxy', async () => {
    const { app } = createApp();
    const request = (clientIp: string) =>
      app.inject({
        headers: { 'x-forwarded-for': clientIp },
        method: 'POST',
        payload: { url: 'not a URL' },
        remoteAddress: '172.18.0.5',
        url: '/api/previews',
      });

    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await request('203.0.113.10')).statusCode).toBe(400);
    }
    expect((await request('203.0.113.10')).statusCode).toBe(429);

    const otherVisitor = await request('203.0.113.11');
    expect(otherVisitor.statusCode).toBe(400);
    expect(otherVisitor.json()).toMatchObject({
      quota: { dailyRemaining: 19, minuteRemaining: 9 },
    });
  });

  it('reuses a normalized URL for five minutes and refreshes the preview token', async () => {
    let now = Date.UTC(2026, 6, 24, 8);
    const { app, externalServices } = createApp({ now: () => now });
    const request = (url: string) =>
      app.inject({ method: 'POST', payload: { url }, url: '/api/previews' });

    const first = await request('https://weibo.com/tv/show/1034:5054085358092320');
    now += 4 * 60_000;
    const cached = await request('https://weibo.com/tv/show/1034:5054085358092320#share');

    expect(first.statusCode).toBe(200);
    expect(cached.statusCode).toBe(200);
    expect(cached.json()).toMatchObject({
      previewTokenExpiresAt: '2026-07-24T08:09:00.000Z',
      quota: { dailyRemaining: 18, minuteRemaining: 9 },
    });
    expect(cached.json().previewToken).not.toBe(first.json().previewToken);
    expect(externalServices.requestPinnedHttp).toHaveBeenCalledTimes(1);
    expect(externalServices.inspectVideo).toHaveBeenCalledTimes(1);

    now += 60_001;
    const expired = await request('https://weibo.com/tv/show/1034:5054085358092320');

    expect(expired.statusCode).toBe(200);
    expect(externalServices.requestPinnedHttp).toHaveBeenCalledTimes(2);
    expect(externalServices.inspectVideo).toHaveBeenCalledTimes(2);
  });

  it('rechecks the cache after acquiring the resolution lease', async () => {
    const cachedPreview: CachedPreview = {
      canCreateTask: true,
      durationSeconds: 30,
      estimatedBytes: 10 * 1024 * 1024,
      formatId: 'cached-720p',
      mediaUrl: 'https://f.video.weibocdn.com/cached.mp4',
      resolution: '1280×720',
      sizeKnown: true,
      sourceUrl: 'https://weibo.com/tv/show/1034:cached',
      thumbnailUrl: 'https://wx1.sinaimg.cn/cached.jpg',
      title: '竞态期间写入的缓存',
      videoId: 'cached',
    };
    const baseProtection = createMemoryPreviewProtectionStore();
    const previewProtection: PreviewProtectionStore = {
      ...baseProtection,
      getCachedPreview: vi
        .fn<PreviewProtectionStore['getCachedPreview']>()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue(cachedPreview),
    };
    const inspectVideo = vi.fn<ExternalServices['inspectVideo']>();
    const { app, externalServices } = createApp({ inspectVideo }, previewProtection);

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:cached' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      selectedFormat: 'cached-720p',
      title: '竞态期间写入的缓存',
      videoId: 'cached',
    });
    expect(externalServices.requestPinnedHttp).not.toHaveBeenCalled();
    expect(inspectVideo).not.toHaveBeenCalled();
  });

  it('returns a stable upstream error for an unsupported thumbnail URL in cache', async () => {
    const previewProtection = createMemoryPreviewProtectionStore();
    await previewProtection.setCachedPreview(
      'https://weibo.com/tv/show/1034:cached-invalid',
      {
        canCreateTask: true,
        durationSeconds: 30,
        estimatedBytes: 10 * 1024 * 1024,
        formatId: 'cached-720p',
        mediaUrl: 'https://f.video.weibocdn.com/cached.mp4',
        resolution: '1280×720',
        sizeKnown: true,
        sourceUrl: 'https://weibo.com/tv/show/1034:cached-invalid',
        thumbnailUrl: 'https://example.com/cached.jpg',
        title: '旧缓存视频',
        videoId: 'cached-invalid',
      },
      Date.UTC(2026, 6, 24, 8, 5),
    );
    const { app } = createApp({}, previewProtection);

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:cached-invalid' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: {
        code: 'UPSTREAM_FAILURE',
        message: '微博视频解析暂时失败，请稍后重试。',
      },
      quota: { dailyRemaining: 19, minuteRemaining: 9 },
    });
  });

  it('allows at most two real resolutions at once', async () => {
    const pending: Array<() => void> = [];
    const inspectVideo = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<ExternalServices['inspectVideo']>>>((resolve) => {
          pending.push(() => resolve(createSuccessfulVideoInspection()));
        }),
    );
    const { app } = createApp({ inspectVideo });
    const request = (id: string) =>
      app.inject({
        method: 'POST',
        payload: { url: `https://weibo.com/tv/show/${id}` },
        url: '/api/previews',
      });

    const first = request('1034:first');
    const second = request('1034:second');
    await vi.waitFor(() => expect(inspectVideo).toHaveBeenCalledTimes(2));

    const busy = await request('1034:third');
    expect(busy.statusCode).toBe(503);
    expect(busy.headers['retry-after']).toBe('1');
    expect(busy.json()).toMatchObject({
      error: {
        code: 'PREVIEW_CAPACITY',
        message: '当前解析请求较多，请稍后重试。',
        retryAfterSeconds: 1,
      },
      quota: { dailyRemaining: 17, minuteRemaining: 7 },
    });
    expect(inspectVideo).toHaveBeenCalledTimes(2);

    pending.splice(0).forEach((resolve) => resolve());
    await Promise.all([first, second]);
  });

  it('aborts a resolution after twenty seconds and releases its capacity', async () => {
    let aborted = false;
    const inspectVideo = vi
      .fn<ExternalServices['inspectVideo']>()
      .mockImplementationOnce(
        ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      )
      .mockResolvedValue(createSuccessfulVideoInspection());
    const { app } = createApp({ inspectVideo });
    await app.ready();
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });
    const request = (id: string) =>
      app.inject({
        method: 'POST',
        payload: { url: `https://weibo.com/tv/show/${id}` },
        url: '/api/previews',
      });

    const pending = request('1034:timeout').then((response) => response);
    await vi.waitFor(() => expect(inspectVideo).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(20_000);
    const timedOut = await pending;

    expect(timedOut.statusCode).toBe(504);
    expect(timedOut.json()).toMatchObject({
      error: { code: 'PREVIEW_TIMEOUT', message: '微博视频解析超时，请重试。' },
      quota: { dailyRemaining: 19, minuteRemaining: 9 },
    });
    expect(aborted).toBe(true);

    const afterTimeout = await request('1034:after-timeout');
    expect(afterTimeout.statusCode).toBe(200);
  });

  it('aborts a hanging DNS resolution after twenty seconds', async () => {
    let aborted = false;
    const resolveDns = vi.fn<ExternalServices['resolveDns']>(
      (_hostname, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
    const { app, externalServices } = createApp({ resolveDns });
    await app.ready();
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });

    const pending = app
      .inject({
        method: 'POST',
        payload: { url: 'https://weibo.com/tv/show/1034:dns-timeout' },
        url: '/api/previews',
      })
      .then((response) => response);
    await vi.waitFor(() => expect(resolveDns).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(20_000);
    const response = await pending;

    expect(response.statusCode).toBe(504);
    expect(response.json()).toMatchObject({ error: { code: 'PREVIEW_TIMEOUT' } });
    expect(aborted).toBe(true);
    expect(externalServices.requestPinnedHttp).not.toHaveBeenCalled();
  });

  it('coalesces concurrent requests for the same normalized URL', async () => {
    let finishInspection: (() => void) | undefined;
    const inspectVideo = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<ExternalServices['inspectVideo']>>>((resolve) => {
          finishInspection = () => resolve(createSuccessfulVideoInspection());
        }),
    );
    const { app } = createApp({ inspectVideo });
    const request = (url: string) =>
      app
        .inject({ method: 'POST', payload: { url }, url: '/api/previews' })
        .then((response) => response);

    const first = request('https://weibo.com/tv/show/1034:5054085358092320');
    await vi.waitFor(() => expect(inspectVideo).toHaveBeenCalledTimes(1));
    const second = request('https://weibo.com/tv/show/1034:5054085358092320#share');
    await new Promise((resolve) => setTimeout(resolve, 20));
    finishInspection?.();

    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.statusCode).toBe(200);
    expect(secondResponse.statusCode).toBe(200);
    expect(secondResponse.json().previewToken).not.toBe(firstResponse.json().previewToken);
    expect(inspectVideo).toHaveBeenCalledTimes(1);
  });

  it('previews a public standard Weibo video URL', async () => {
    const { app } = createInspectorApp();

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      canCreateTask: true,
      durationSeconds: 95,
      estimatedBytes: 120 * 1024 * 1024,
      resolution: '1920×1080',
      selectedFormat: 'mp4-1080p',
      sizeKnown: true,
      thumbnailUrl: expect.stringMatching(/^\/api\/thumbnails\/[a-f0-9]{24}$/),
      title: '测试视频',
      videoId: '5054085358092320',
    });
    expect(response.json().previewToken).toEqual(expect.any(String));
    expect(response.json().previewTokenExpiresAt).toBe('2026-07-24T08:05:00.000Z');
    expect(response.body).not.toContain('f.video.weibocdn.com');
    expect(response.body).not.toContain('thumbnailToken');
    expect(response.body).not.toContain('sinaimg.cn');
  });

  it('proxies the thumbnail through the same origin with a Weibo referer', async () => {
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const metadataUpstream = createWeiboUpstream();
    const upstream = vi.fn(async (request: PinnedHttpRequest) => {
      if (request.url.hostname === 'wx1.sinaimg.cn') {
        if (request.headers?.referer !== 'https://weibo.com/') return { statusCode: 403 };
        return {
          bodyBytes: image,
          contentType: 'image/jpeg',
          statusCode: 200,
        };
      }
      return metadataUpstream(request);
    });
    const { app } = createInspectorApp({ upstream });

    const preview = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });
    const thumbnailUrl = preview.json().thumbnailUrl as string;

    expect(thumbnailUrl).toMatch(/^\/api\/thumbnails\/[a-f0-9]{24}$/);
    expect(preview.headers['set-cookie']).toContain('HttpOnly');
    expect(preview.headers['set-cookie']).toContain('Secure');
    expect(preview.headers['set-cookie']).toContain('SameSite=Strict');
    const thumbnail = await requestThumbnail(app, preview);
    expect(thumbnail.statusCode).toBe(200);
    expect(thumbnail.headers['content-type']).toBe('image/jpeg');
    expect(thumbnail.rawPayload).toEqual(image);
  });

  it('rejects and briefly caches an empty or failed thumbnail response', async () => {
    let now = Date.UTC(2026, 6, 24, 8);
    let upstreamRecovered = false;
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const { app } = createApp({
      inspectVideo: vi.fn(async () => ({
        ...createSuccessfulVideoInspection(),
        thumbnailUrl: 'https://wx1.sinaimg.cn/cover.jpg',
      })),
      now: vi.fn(() => now),
      requestPinnedHttp: vi.fn(async (request) => {
        if (request.url.hostname === 'weibo.com') return { statusCode: 200 };
        return upstreamRecovered
          ? { bodyBytes: image, contentType: 'image/jpeg', statusCode: 200 }
          : { bodyBytes: Buffer.alloc(0), contentType: 'image/jpeg', statusCode: 200 };
      }),
    });
    const preview = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    const emptyResponse = await requestThumbnail(app, preview);
    upstreamRecovered = true;
    const cachedFailure = await requestThumbnail(app, preview);
    now += 10_001;
    const recovered = await requestThumbnail(app, preview);

    expect(emptyResponse.statusCode).toBe(502);
    expect(cachedFailure.statusCode).toBe(502);
    expect(recovered.statusCode).toBe(200);
    expect(recovered.rawPayload).toEqual(image);
  });

  it('rejects a thumbnail redirect to a host outside the allowlist', async () => {
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const metadataUpstream = createWeiboUpstream();
    const upstream = vi.fn(async (request: PinnedHttpRequest) => {
      if (request.url.hostname === 'wx1.sinaimg.cn') {
        return { location: 'https://example.com/cover.jpg', statusCode: 302 };
      }
      if (request.url.hostname === 'example.com') {
        return { bodyBytes: image, contentType: 'image/jpeg', statusCode: 200 };
      }
      return metadataUpstream(request);
    });
    const { app } = createInspectorApp({ upstream });
    const preview = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    const thumbnail = await requestThumbnail(app, preview);

    expect(thumbnail.statusCode).toBe(502);
  });

  it('rejects a thumbnail host that resolves to a private address', async () => {
    const metadataUpstream = createWeiboUpstream();
    const upstream = vi.fn(async (request: PinnedHttpRequest) => {
      if (request.url.hostname === 'wx1.sinaimg.cn') {
        return {
          bodyBytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
          contentType: 'image/jpeg',
          statusCode: 200,
        };
      }
      return metadataUpstream(request);
    });
    const resolveDns = vi.fn(async (hostname: string) =>
      hostname === 'wx1.sinaimg.cn'
        ? [{ address: '127.0.0.1', family: 4 as const }]
        : [{ address: '8.8.8.8', family: 4 as const }],
    );
    const { app } = createInspectorApp({ resolveDns, upstream });
    const preview = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    const thumbnail = await requestThumbnail(app, preview);

    expect(thumbnail.statusCode).toBe(502);
  });

  it('revalidates DNS after an allowed thumbnail redirect', async () => {
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const metadataUpstream = createWeiboUpstream();
    const upstream = vi.fn(async (request: PinnedHttpRequest) => {
      if (request.url.hostname === 'wx1.sinaimg.cn') {
        return { location: 'https://wx2.sinaimg.cn/cover.jpg', statusCode: 302 };
      }
      if (request.url.hostname === 'wx2.sinaimg.cn') {
        const pinnedToSecondHost = request.approvedAddresses.some(
          ({ address }) => address === '1.1.1.1',
        );
        return pinnedToSecondHost
          ? { bodyBytes: image, contentType: 'image/jpeg', statusCode: 200 }
          : { statusCode: 502 };
      }
      return metadataUpstream(request);
    });
    const resolveDns = vi.fn(async (hostname: string) => [
      { address: hostname === 'wx2.sinaimg.cn' ? '1.1.1.1' : '8.8.8.8', family: 4 as const },
    ]);
    const { app } = createInspectorApp({ resolveDns, upstream });
    const preview = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    const thumbnail = await requestThumbnail(app, preview);

    expect(thumbnail.statusCode).toBe(200);
    expect(thumbnail.rawPayload).toEqual(image);
  });

  it('rejects a thumbnail after more than three redirects', async () => {
    const metadataUpstream = createWeiboUpstream();
    const upstream = vi.fn(async (request: PinnedHttpRequest) => {
      if (request.url.hostname.endsWith('.sinaimg.cn')) {
        const hop = Number(request.url.searchParams.get('hop') ?? '0');
        return {
          location: `https://wx1.sinaimg.cn/cover.jpg?hop=${hop + 1}`,
          statusCode: 302,
        };
      }
      return metadataUpstream(request);
    });
    const { app } = createInspectorApp({ upstream });
    const preview = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    const thumbnail = await requestThumbnail(app, preview);

    expect(thumbnail.statusCode).toBe(502);
  });

  it('coalesces concurrent thumbnail requests and caches the result', async () => {
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const metadataUpstream = createWeiboUpstream();
    let releaseFirstRequest: (() => void) | undefined;
    let markFirstRequestStarted: (() => void) | undefined;
    const firstRequestStarted = new Promise<void>((resolve) => {
      markFirstRequestStarted = resolve;
    });
    let firstImageRequest = true;
    const upstream = vi.fn(async (request: PinnedHttpRequest) => {
      if (request.url.hostname !== 'wx1.sinaimg.cn') return metadataUpstream(request);
      if (!firstImageRequest) return { statusCode: 503 };
      firstImageRequest = false;
      markFirstRequestStarted?.();
      await new Promise<void>((resolve) => {
        releaseFirstRequest = resolve;
      });
      return { bodyBytes: image, contentType: 'image/jpeg', statusCode: 200 };
    });
    const { app } = createInspectorApp({ upstream });
    const preview = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });
    const first = requestThumbnail(app, preview);
    await firstRequestStarted;
    const second = requestThumbnail(app, preview);
    releaseFirstRequest?.();
    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    const cachedResponse = await requestThumbnail(app, preview);

    expect(firstResponse.statusCode).toBe(200);
    expect(secondResponse.statusCode).toBe(200);
    expect(cachedResponse.statusCode).toBe(200);
    expect(cachedResponse.rawPayload).toEqual(image);
  });

  it('queues thumbnail requests beyond the upstream concurrency limit', async () => {
    const pending: Array<() => void> = [];
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    let activeImageRequests = 0;
    const { app } = createApp({
      inspectVideo: vi.fn(async ({ url }) => ({
        ...createSuccessfulVideoInspection(),
        thumbnailUrl: `https://${url.pathname.split(':').at(-1)}.sinaimg.cn/cover.jpg`,
      })),
      requestPinnedHttp: vi.fn(async (request) => {
        if (request.url.hostname === 'weibo.com') return { statusCode: 200 };
        activeImageRequests += 1;
        if (activeImageRequests > 2) return { statusCode: 503 };
        if (request.url.hostname !== 'third.sinaimg.cn') {
          await new Promise<void>((resolve) => pending.push(resolve));
        }
        activeImageRequests -= 1;
        return { bodyBytes: image, contentType: 'image/jpeg', statusCode: 200 };
      }),
    });
    const previews = await Promise.all(
      ['first', 'second', 'third'].map(async (id) => {
        return app.inject({
          method: 'POST',
          payload: { url: `https://weibo.com/tv/show/1034:${id}` },
          url: '/api/previews',
        });
      }),
    );
    const [firstPreview, secondPreview, thirdPreview] = previews;
    if (!firstPreview || !secondPreview || !thirdPreview) {
      throw new Error('Expected three preview responses');
    }

    const first = requestThumbnail(app, firstPreview, '203.0.113.1');
    const second = requestThumbnail(app, secondPreview, '203.0.113.2');
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const third = requestThumbnail(app, thirdPreview, '203.0.113.3');
    pending.shift()?.();
    const queued = await third;

    expect(queued.statusCode).toBe(200);
    pending.splice(0).forEach((resolve) => resolve());
    await Promise.all([first, second]);
  });

  it('allows only one distinct upstream thumbnail request per client', async () => {
    let releaseFirstRequest: (() => void) | undefined;
    let markFirstRequestStarted: (() => void) | undefined;
    const firstRequestStarted = new Promise<void>((resolve) => {
      markFirstRequestStarted = resolve;
    });
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const { app } = createApp({
      inspectVideo: vi.fn(async ({ url }) => ({
        ...createSuccessfulVideoInspection(),
        thumbnailUrl: `https://${url.pathname.split(':').at(-1)}.sinaimg.cn/cover.jpg`,
      })),
      requestPinnedHttp: vi.fn(async (request) => {
        if (request.url.hostname === 'weibo.com') return { statusCode: 200 };
        markFirstRequestStarted?.();
        await new Promise<void>((resolve) => {
          releaseFirstRequest = resolve;
        });
        return { bodyBytes: image, contentType: 'image/jpeg', statusCode: 200 };
      }),
    });
    const previews = await Promise.all(
      ['first', 'second'].map((id) =>
        app.inject({
          method: 'POST',
          payload: { url: `https://weibo.com/tv/show/1034:${id}` },
          url: '/api/previews',
        }),
      ),
    );
    const [firstPreview, secondPreview] = previews;
    if (!firstPreview || !secondPreview) throw new Error('Expected two preview responses');

    const first = requestThumbnail(app, firstPreview, '203.0.113.10');
    await firstRequestStarted;
    const second = await requestThumbnail(app, secondPreview, '203.0.113.10');
    releaseFirstRequest?.();

    expect(second.statusCode).toBe(503);
    expect((await first).statusCode).toBe(200);
  });

  it('rejects thumbnail URLs outside the Sina image host allowlist', async () => {
    const inspection = createSuccessfulVideoInspection();
    const { app } = createApp({
      inspectVideo: vi.fn(async () => ({
        ...inspection,
        thumbnailUrl: 'https://example.com/cover.jpg',
      })),
    });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: { code: 'UPSTREAM_FAILURE' } });
  });

  it('rejects invalid thumbnail proxy tokens without contacting the upstream host', async () => {
    const { app } = createApp();

    const response = await app.inject({
      method: 'GET',
      url: '/api/thumbnails/invalid',
    });

    expect(response.statusCode).toBe(404);
  });

  it('creates an anonymous visitor session when Weibo redirects public metadata requests', async () => {
    const upstream = createWeiboUpstream({ requiresVisitorSession: true });
    const { app } = createInspectorApp({ upstream });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ title: '测试视频' });
    const requestsWithCookie = upstream.mock.calls
      .map(([request]) => request)
      .filter((request) => request.headers?.cookie);
    expect(requestsWithCookie.length).toBeGreaterThan(0);
    expect(requestsWithCookie.every((request) => request.url.hostname === 'weibo.com')).toBe(true);
  });

  it('accepts dots in Weibo visitor SUBP credentials', async () => {
    const upstream = createWeiboUpstream({
      requiresVisitorSession: true,
      visitorSubp: 'visitor.subp',
    });
    const { app } = createInspectorApp({ upstream });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(
      upstream.mock.calls.some(
        ([request]) => request.headers?.cookie === 'SUB=visitor-sub; SUBP=visitor.subp',
      ),
    ).toBe(true);
  });

  it('uses GET when resolving a t.cn short link', async () => {
    const requestPinnedHttp = vi.fn(async (request: PinnedHttpRequest) => {
      if (request.url.hostname === 't.cn') {
        return request.method === 'GET'
          ? {
              location: 'https://weibo.com/tv/show/1034:5054085358092320',
              statusCode: 302,
            }
          : { statusCode: 200 };
      }
      return { statusCode: 200 };
    });
    const { app } = createApp({ requestPinnedHttp });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'http://t.cn/AX9E36Cs' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(requestPinnedHttp.mock.calls[0]?.[0].method).toBe('GET');
  });

  it('revalidates every redirect and pins each request to its approved DNS result', async () => {
    const resolveDns = vi.fn(async (hostname: string) => {
      const addresses: Record<string, string> = {
        't.cn': '8.8.8.8',
        'www.weibo.com': '8.8.4.4',
        'weibo.com': '1.1.1.1',
      };
      return [{ address: addresses[hostname] ?? '9.9.9.9', family: 4 as const }];
    });
    const upstream = createWeiboUpstream({
      redirect: (url) => {
        if (url.hostname === 't.cn') {
          return { location: 'https://www.weibo.com/redirect/first', statusCode: 302 };
        }
        if (url.pathname === '/redirect/first') {
          return {
            location: 'https://weibo.com/tv/show/1034:5054085358092320',
            statusCode: 301,
          };
        }
        return undefined;
      },
      title: '短链接视频',
    });
    const { app, requestPinnedHttp } = createInspectorApp({ resolveDns, upstream });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://t.cn/A6example' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(resolveDns.mock.calls.map(([hostname]) => hostname)).toEqual([
      't.cn',
      'www.weibo.com',
      'weibo.com',
      'weibo.com',
      'weibo.com',
    ]);
    expect(requestPinnedHttp.mock.calls.map(([request]) => request.approvedAddresses)).toEqual([
      [{ address: '8.8.8.8', family: 4 }],
      [{ address: '8.8.4.4', family: 4 }],
      [{ address: '1.1.1.1', family: 4 }],
      [{ address: '1.1.1.1', family: 4 }],
      [{ address: '1.1.1.1', family: 4 }],
    ]);
    expect(response.json()).toMatchObject({ title: '短链接视频' });
  });

  it('rejects a redirect resolving to a private address before connecting to it', async () => {
    const requestPinnedHttp = vi
      .fn()
      .mockResolvedValueOnce({
        location: 'https://weibo.com/tv/show/1034:5054085358092320',
        statusCode: 302,
      })
      .mockResolvedValueOnce({ statusCode: 200 });
    const resolveDns = vi
      .fn()
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    const { app } = createApp({ requestPinnedHttp, resolveDns });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://t.cn/A6example' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'UNSAFE_ADDRESS', message: '该地址未通过安全检查。' },
    });
    expect(requestPinnedHttp).toHaveBeenCalledTimes(1);
  });

  it('rejects DNS rebinding before the inspector metadata request connects', async () => {
    const resolveDns = vi
      .fn()
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    const { app, requestPinnedHttp } = createInspectorApp({ resolveDns });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'UNSAFE_ADDRESS', message: '该地址未通过安全检查。' },
    });
    expect(requestPinnedHttp).toHaveBeenCalledTimes(1);
  });

  it('falls back to the highest MP4 format whose known size is at most 500 MB', async () => {
    const { app } = createInspectorApp({
      upstream: createWeiboUpstream({
        durationSeconds: 120,
        formats: [
          {
            height: 2160,
            label: '2160p',
            size: 620 * 1024 * 1024,
            url: 'https://f.video.weibocdn.com/playback?id=high',
            width: 3840,
          },
          {
            height: 1080,
            label: '1080p',
            size: 480 * 1024 * 1024,
            url: 'https://f.video.weibocdn.com/playback?id=medium',
            width: 1920,
          },
          {
            height: 720,
            label: '720p',
            size: 180 * 1024 * 1024,
            url: 'https://f.video.weibocdn.com/playback?id=low',
            width: 1280,
          },
        ],
        title: '格式降档',
      }),
    });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      estimatedBytes: 480 * 1024 * 1024,
      resolution: '1920×1080',
      selectedFormat: '1080p',
      sizeKnown: true,
    });
  });

  it('rejects the preview when every known MP4 format exceeds 500 MB', async () => {
    const { app } = createInspectorApp({
      upstream: createWeiboUpstream({
        durationSeconds: 120,
        formats: [
          {
            height: 720,
            label: '720p',
            size: 501 * 1024 * 1024,
            url: 'https://f.video.weibocdn.com/playback?id=low',
            width: 1280,
          },
        ],
        title: '超大视频',
      }),
    });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      error: {
        code: 'VIDEO_TOO_LARGE',
        message: '该视频的可用格式均超过 500 MB，无法生成下载文件。',
      },
    });
  });

  it('allows the highest MP4 format with unknown size and marks runtime validation', async () => {
    const { app } = createInspectorApp({
      upstream: createWeiboUpstream({
        durationSeconds: 120,
        formats: [
          {
            height: 1080,
            label: '1080p-unknown',
            size: null,
            url: 'https://f.video.weibocdn.com/playback?id=unknown',
            width: 1920,
          },
        ],
        title: '未知大小',
      }),
    });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/tv/show/1034:5054085358092320' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      canCreateTask: true,
      estimatedBytes: null,
      selectedFormat: '1080p-unknown',
      sizeKnown: false,
    });
  });

  it.each([
    ['not a URL', 'INVALID_URL'],
    ['ftp://weibo.com/123/video', 'INVALID_URL'],
    ['https://user:password@weibo.com/123/video', 'INVALID_URL'],
    ['https://weibo.com:8443/123/video', 'INVALID_URL'],
    ['https://127.0.0.1/123/video', 'INVALID_URL'],
    ['https://[::1]/123/video', 'INVALID_URL'],
    ['https://youtube.com/watch?v=video', 'UNSUPPORTED_PLATFORM'],
  ])('rejects unsupported input %s with stable code %s', async (url, code) => {
    const { app, externalServices } = createApp();

    const response = await app.inject({
      method: 'POST',
      payload: { url },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code } });
    expect(externalServices.resolveDns).not.toHaveBeenCalled();
  });

  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '224.0.0.1',
    '240.0.0.1',
    '::1',
    'fe80::1',
    'ff02::1',
    '2001:10::1',
    '2001:db8::1',
    '2002::1',
    '3ffe::1',
    '3fff::1',
  ])('rejects forbidden resolved address %s', async (address) => {
    const family = address.includes(':') ? (6 as const) : (4 as const);
    const { app, externalServices } = createApp({
      resolveDns: vi.fn(async () => [{ address, family }]),
    });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/123456/video' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'UNSAFE_ADDRESS' } });
    expect(externalServices.requestPinnedHttp).not.toHaveBeenCalled();
  });

  it('stops after at most five redirects', async () => {
    const requestPinnedHttp = vi.fn(async ({ url }: PinnedHttpRequest) => ({
      location: `https://weibo.com/123456/redirect${Number(url.pathname.match(/\d+$/)?.[0] ?? 0) + 1}`,
      statusCode: 302,
    }));
    const { app } = createApp({ requestPinnedHttp });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://t.cn/A6example' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'TOO_MANY_REDIRECTS' } });
    expect(requestPinnedHttp).toHaveBeenCalledTimes(6);
  });

  it.each([
    ['login_required', 'LOGIN_REQUIRED'],
    ['private_video', 'PRIVATE_VIDEO'],
    ['upstream_failure', 'UPSTREAM_FAILURE'],
  ] as const)('maps %s inspection failures to %s', async (failure, code) => {
    const statusResponse: Record<typeof failure, PinnedHttpResponse> = {
      login_required: {
        location: 'https://passport.weibo.com/visitor/visitor',
        statusCode: 302,
      },
      private_video: { statusCode: 403 },
      upstream_failure: { statusCode: 502 },
    };
    const { app } = createInspectorApp({
      upstream: createWeiboUpstream({ statusResponse: statusResponse[failure] }),
    });

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://weibo.com/123456/video' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(code === 'UPSTREAM_FAILURE' ? 502 : 422);
    expect(response.json()).toMatchObject({ error: { code } });
  });

  it('accepts the standard video.weibo.com URL shape', async () => {
    const { app } = createInspectorApp();

    const response = await app.inject({
      method: 'POST',
      payload: { url: 'https://video.weibo.com/show?fid=1034:4967272104787984' },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
  });

  it('uses the selected component video when the status contains mixed media', async () => {
    const sourceId = '1034:5326793888956462';
    const upstream = createWeiboUpstream({
      componentPlayInfo: {
        cover_image: '//wx1.sinaimg.cn/target-cover.jpg',
        duration: '0:56',
        duration_time: 56.266,
        id: sourceId,
        mid: '5326794062563634',
        oid: sourceId,
        title: '目标视频',
        urls: {
          '标清 480P': '//f.video.weibocdn.com/target-480.mp4?template=852x480.25.0',
          '高清 720P': '//f.video.weibocdn.com/target-720.mp4?template=1280x720.25.0',
        },
      },
      statusResponse: {
        body: JSON.stringify({
          id: '5326794062563634',
          mix_media_info: {
            items: [
              { data: { oid: '1034:other-video' }, type: 'video' },
              { data: { oid: sourceId }, type: 'video' },
            ],
          },
          text_raw: '混合媒体微博',
        }),
        statusCode: 200,
      },
    });
    const { app } = createInspectorApp({ upstream });

    const response = await app.inject({
      method: 'POST',
      payload: { url: `https://video.weibo.com/show?fid=${sourceId}` },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      durationSeconds: 56.266,
      estimatedBytes: null,
      resolution: '1280×720',
      selectedFormat: '高清 720P',
      sizeKnown: false,
      title: '目标视频',
      videoId: sourceId,
    });
  });

  it('preserves known status sizes when component metadata is complete', async () => {
    const sourceId = '1034:known-size-video';
    const upstream = createWeiboUpstream({
      componentPlayInfo: {
        cover_image: '//wx1.sinaimg.cn/component-cover.jpg',
        duration_time: 120,
        id: sourceId,
        mid: '5054085358092320',
        title: '组件标题',
        urls: {
          '高清 720P': '//f.video.weibocdn.com/component-video.mp4?template=1280x720.25.0',
        },
      },
      formats: [
        {
          height: 720,
          label: 'mp4-720p',
          size: 600 * 1024 * 1024,
          url: 'https://f.video.weibocdn.com/status-video.mp4',
          width: 1280,
        },
      ],
      title: '状态接口标题',
    });
    const { app } = createInspectorApp({ upstream });

    const response = await app.inject({
      method: 'POST',
      payload: { url: `https://video.weibo.com/show?fid=${sourceId}` },
      url: '/api/previews',
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VIDEO_TOO_LARGE' } });
  });
});
