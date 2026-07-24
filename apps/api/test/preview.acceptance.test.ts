import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../src/app.js';
import type {
  ExternalServices,
  PinnedHttpRequest,
  PinnedHttpResponse,
} from '../src/runtime/external-services.js';
import { createWeiboInspector } from '../src/runtime/weibo-inspector.js';

const apps: Array<ReturnType<typeof buildApp>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function createApp(overrides: Partial<ExternalServices> = {}) {
  const externalServices: ExternalServices = {
    inspectVideo: vi.fn(async () => ({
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
    })),
    now: vi.fn(() => Date.UTC(2026, 6, 24, 8)),
    requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
    resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
    runDownload: vi.fn(async () => ({ exitCode: 0 })),
    runMerge: vi.fn(async () => ({ exitCode: 0 })),
    ...overrides,
  };
  const app = buildApp({
    checkReadiness: async () => ({
      redis: { status: 'ok' },
      storage: { status: 'ok' },
      worker: { status: 'ok' },
    }),
    externalServices,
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
  durationSeconds?: number;
  formats?: readonly UpstreamFormat[];
  requiresVisitorSession?: boolean;
  redirect?: (url: URL) => { location: string; statusCode: number } | undefined;
  statusResponse?: PinnedHttpResponse;
  title?: string;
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
          body: 'window.visitor_gray_callback && visitor_gray_callback({"retcode":20000000,"data":{"sub":"visitor-sub","subp":"visitor-subp"}});',
          statusCode: 200,
        };
      }
    }
    if ((request.method ?? 'HEAD') === 'HEAD') {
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
          data: { Component_Play_Playinfo: { mid: '5054085358092320' } },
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

describe('video preview HTTP API', () => {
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
      thumbnailUrl: 'https://wx1.sinaimg.cn/cover.jpg',
      title: '测试视频',
      videoId: '5054085358092320',
    });
    expect(response.json().previewToken).toEqual(expect.any(String));
    expect(response.json().previewTokenExpiresAt).toBe('2026-07-24T08:05:00.000Z');
    expect(response.body).not.toContain('f.video.weibocdn.com');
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
    expect(response.json()).toEqual({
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
    expect(response.json()).toEqual({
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
    expect(response.json()).toEqual({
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
});
