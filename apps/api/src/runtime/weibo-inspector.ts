import {
  VideoInspectionError,
  type ExternalServices,
  type PinnedHttpRequest,
  type VideoFormat,
  type VideoInspection,
} from './external-services.js';
import { resolvePublicAddresses, SafeDnsError } from './safe-dns.js';

interface WeiboInspectorDependencies {
  requestPinnedHttp: ExternalServices['requestPinnedHttp'];
  resolveDns: ExternalServices['resolveDns'];
}

interface WeiboVisitorSession {
  cookie?: string;
}

const VISITOR_HOSTS = new Set(['passport.weibo.com', 'visitor.passport.weibo.cn']);

export function createWeiboInspector(
  dependencies: WeiboInspectorDependencies,
): ExternalServices['inspectVideo'] {
  return ({ signal, url }) => inspectWeiboVideo(url, signal, dependencies);
}

async function inspectWeiboVideo(
  sourceUrl: URL,
  signal: AbortSignal,
  dependencies: WeiboInspectorDependencies,
): Promise<VideoInspection> {
  const sourceId = getSourceId(sourceUrl);
  let statusId = sourceId;
  let componentInspection: VideoInspection | null = null;
  const visitorSession: WeiboVisitorSession = {};

  if (sourceUrl.pathname.startsWith('/tv/show/') || sourceUrl.searchParams.has('fid')) {
    const componentUrl = new URL('https://weibo.com/tv/api/component');
    componentUrl.searchParams.set('page', `/tv/show/${sourceId}`);
    const body = `data=${encodeURIComponent(JSON.stringify({ Component_Play_Playinfo: { oid: sourceId } }))}`;
    const component = await requestWeiboJson(componentUrl, signal, dependencies, visitorSession, {
      body,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: sourceUrl.href,
      },
      method: 'POST',
    });
    const componentPlayInfo = readRecord(readRecord(component.data)?.Component_Play_Playinfo);
    componentInspection = parseComponentInspection(componentPlayInfo);

    const componentStatusId = readString(componentPlayInfo?.mid);
    if (!componentStatusId) throw new VideoInspectionError('upstream_failure');
    statusId = componentStatusId;
  }

  const statusUrl = new URL('https://weibo.com/ajax/statuses/show');
  statusUrl.searchParams.set('id', statusId);
  const status = await requestWeiboJson(statusUrl, signal, dependencies, visitorSession, {
    headers: { referer: 'https://weibo.com/' },
    method: 'GET',
  });
  try {
    return parseInspection(status);
  } catch (error) {
    if (
      componentInspection &&
      isMixedMediaStatus(status) &&
      error instanceof VideoInspectionError &&
      error.failure === 'upstream_failure'
    ) {
      return componentInspection;
    }
    throw error;
  }
}

function isMixedMediaStatus(status: Record<string, unknown>): boolean {
  const items = readRecord(status.mix_media_info)?.items;
  return (
    Array.isArray(items) &&
    items.some((item) => readString(readRecord(item)?.type)?.toLowerCase() === 'video')
  );
}

function parseComponentInspection(
  playInfo: Record<string, unknown> | null,
): VideoInspection | null {
  if (!playInfo) return null;

  const title = readString(playInfo.title) ?? readString(playInfo.name);
  const thumbnailUrl = readHttpUrl(playInfo.cover_image) ?? readHttpUrl(playInfo.page_pic);
  const durationSeconds = readDuration(playInfo.duration_time) ?? readDuration(playInfo.duration);
  const videoId =
    readString(playInfo.id) ?? readString(playInfo.oid) ?? readString(playInfo.media_id);
  const formats = parseComponentFormats(playInfo);
  if (!title || !thumbnailUrl || durationSeconds === null || !videoId || formats.length === 0) {
    return null;
  }

  return { durationSeconds, formats, thumbnailUrl, title, videoId };
}

function parseComponentFormats(playInfo: Record<string, unknown>): VideoFormat[] {
  const urls = readRecord(playInfo.urls);
  const formats = Object.entries(urls ?? {}).flatMap(([formatId, value]) => {
    const format = createComponentFormat(formatId, value);
    return format ? [format] : [];
  });
  if (formats.length > 0) return formats;

  const streamUrl = readString(playInfo.stream_url);
  const format = createComponentFormat('mp4', streamUrl);
  return format ? [format] : [];
}

function createComponentFormat(formatId: string, value: unknown): VideoFormat | null {
  const mediaUrl = readHttpUrl(value);
  if (!mediaUrl) return null;

  const url = new URL(mediaUrl);
  const resolution = `${url.searchParams.get('template') ?? ''} ${formatId}`.match(
    /(\d{2,5})x(\d{2,5})/i,
  );
  const labelHeight = formatId.match(/(\d{3,4})p/i)?.[1];
  const height = resolution ? Number(resolution[2]) : Number(labelHeight ?? 0);
  const width = resolution ? Number(resolution[1]) : 0;

  return {
    container: url.pathname.toLowerCase().endsWith('.mp4') ? 'mp4' : '',
    estimatedBytes: null,
    formatId,
    height,
    mediaUrl,
    width,
  };
}

async function requestWeiboJson(
  url: URL,
  signal: AbortSignal,
  dependencies: WeiboInspectorDependencies,
  visitorSession: WeiboVisitorSession,
  options: Pick<PinnedHttpRequest, 'body' | 'headers' | 'method'>,
): Promise<Record<string, unknown>> {
  let response = await requestWeibo(url, signal, dependencies, visitorSession.cookie, options);
  if (isWeiboVisitorRedirect(response.location, url)) {
    if (visitorSession.cookie) throw new VideoInspectionError('login_required');
    visitorSession.cookie = await createVisitorCookie(
      new URL(response.location!, url),
      url,
      signal,
      dependencies,
    );
    response = await requestWeibo(url, signal, dependencies, visitorSession.cookie, options);
    if (isWeiboVisitorRedirect(response.location, url)) {
      throw new VideoInspectionError('login_required');
    }
  }

  if (response.statusCode >= 300 && response.statusCode < 400) {
    throw new VideoInspectionError('upstream_failure');
  }
  if (response.statusCode === 401 || response.statusCode === 403) {
    throw new VideoInspectionError('private_video');
  }
  if (response.statusCode < 200 || response.statusCode >= 300 || !response.body) {
    throw new VideoInspectionError('upstream_failure');
  }

  try {
    return readRecord(JSON.parse(response.body)) ?? {};
  } catch {
    throw new VideoInspectionError('upstream_failure');
  }
}

async function requestWeibo(
  url: URL,
  signal: AbortSignal,
  dependencies: WeiboInspectorDependencies,
  visitorCookie: string | undefined,
  options: Pick<PinnedHttpRequest, 'body' | 'headers' | 'method'>,
) {
  let addresses;
  try {
    addresses = await resolvePublicAddresses(dependencies.resolveDns, url.hostname, signal);
  } catch (error) {
    if (error instanceof SafeDnsError && error.failure === 'unsafe_address') {
      throw new VideoInspectionError('unsafe_address');
    }
    throw new VideoInspectionError('upstream_failure');
  }

  return dependencies.requestPinnedHttp({
    ...options,
    approvedAddresses: addresses,
    headers: visitorCookie ? { ...options.headers, cookie: visitorCookie } : options.headers,
    signal,
    url,
  });
}

async function createVisitorCookie(
  visitorUrl: URL,
  returnUrl: URL,
  signal: AbortSignal,
  dependencies: WeiboInspectorDependencies,
): Promise<string> {
  const visitorPage = await requestWeibo(visitorUrl, signal, dependencies, undefined, {
    method: 'GET',
  });
  if (visitorPage.statusCode !== 200 || !visitorPage.body) {
    throw new VideoInspectionError('upstream_failure');
  }

  const requestId = visitorPage.body.match(/var request_id = "([A-Za-z0-9_-]+)"/)?.[1];
  const version =
    visitorPage.body.match(/genvisitor2', 'cb=visitor_gray_callback&ver=(\d+)/)?.[1] ??
    visitorPage.body.match(/var version = "(\d+)"/)?.[1];
  if (!requestId || !version) throw new VideoInspectionError('upstream_failure');

  const generateUrl = new URL('/visitor/genvisitor2', visitorUrl);
  const body = new URLSearchParams({
    cb: 'visitor_gray_callback',
    from: 'weibo',
    request_id: requestId,
    return_url: returnUrl.href,
    rid: String(Date.now()),
    tid: '',
    ver: version,
    webdriver: 'undefined',
  }).toString();
  const generated = await requestWeibo(generateUrl, signal, dependencies, undefined, {
    body,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      referer: visitorUrl.href,
    },
    method: 'POST',
  });
  if (generated.statusCode !== 200 || !generated.body) {
    throw new VideoInspectionError('upstream_failure');
  }

  const jsonStart = generated.body.indexOf('{');
  const jsonEnd = generated.body.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    throw new VideoInspectionError('upstream_failure');
  }

  try {
    const payload = readRecord(JSON.parse(generated.body.slice(jsonStart, jsonEnd + 1)));
    const data = readRecord(payload?.data);
    const sub = readString(data?.sub);
    const subp = readString(data?.subp);
    if (
      readNumber(payload?.retcode) !== 20_000_000 ||
      !sub?.match(/^[A-Za-z0-9._-]+$/) ||
      !subp?.match(/^[A-Za-z0-9._-]+$/)
    ) {
      throw new VideoInspectionError('upstream_failure');
    }
    return `SUB=${sub}; SUBP=${subp}`;
  } catch {
    throw new VideoInspectionError('upstream_failure');
  }
}

export function isWeiboVisitorRedirect(location: string | undefined, baseUrl: URL): boolean {
  if (!location) return false;
  try {
    const url = new URL(location, baseUrl);
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.port === '' &&
      VISITOR_HOSTS.has(url.hostname.toLowerCase()) &&
      url.pathname === '/visitor/visitor'
    );
  } catch {
    return false;
  }
}

function parseInspection(status: Record<string, unknown>): VideoInspection {
  if (status.ok === 0) {
    const upstreamMessage = readString(status.msg) ?? readString(status.message) ?? '';
    if (upstreamMessage.includes('登录')) throw new VideoInspectionError('login_required');
    if (/权限|不存在|删除|仅自己/.test(upstreamMessage)) {
      throw new VideoInspectionError('private_video');
    }
    throw new VideoInspectionError('upstream_failure');
  }

  const pageInfo = readRecord(status.page_info);
  const mediaInfo = readRecord(pageInfo?.media_info);
  const playbackList = Array.isArray(mediaInfo?.playback_list) ? mediaInfo.playback_list : [];
  const formats = playbackList.flatMap((item): VideoFormat[] => {
    const playInfo = readRecord(readRecord(item)?.play_info);
    const mediaUrl = readString(playInfo?.url);
    if (!mediaUrl) return [];
    const mime = readString(playInfo?.mime);
    return [
      {
        container: mime?.includes('mp4') ? 'mp4' : (mime ?? ''),
        estimatedBytes: readNumber(playInfo?.size),
        formatId: readString(playInfo?.label) ?? readString(playInfo?.quality_desc) ?? 'mp4',
        height: readNumber(playInfo?.height) ?? 0,
        mediaUrl,
        width: readNumber(playInfo?.width) ?? 0,
      },
    ];
  });

  const title =
    readString(mediaInfo?.video_title) ??
    readString(mediaInfo?.kol_title) ??
    readString(mediaInfo?.name) ??
    readString(status.text_raw);
  const thumbnailUrl = readString(pageInfo?.page_pic);
  const durationSeconds = readNumber(mediaInfo?.duration);
  if (!title || !thumbnailUrl || durationSeconds === null) {
    throw new VideoInspectionError('upstream_failure');
  }

  const videoId = readString(status.id) ?? readString(status.id_str) ?? readString(status.mid);
  if (!videoId) throw new VideoInspectionError('upstream_failure');

  return { durationSeconds, formats, thumbnailUrl, title, videoId };
}

function getSourceId(url: URL): string {
  const fid = url.searchParams.get('fid');
  if (fid) return fid;
  const parts = url.pathname.split('/').filter(Boolean);
  return parts.at(-1) ?? '';
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readDuration(value: unknown): number | null {
  const number = readNumber(value);
  if (number !== null) return number;

  const parts = readString(value)?.split(':').map(Number);
  if (!parts || parts.length < 2 || parts.some((part) => !Number.isFinite(part))) return null;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function readHttpUrl(value: unknown): string | null {
  const rawUrl = readString(value);
  if (!rawUrl) return null;

  try {
    const url = new URL(rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}
