import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';

import { isPublicAddress } from '../preview/network-safety.js';
import {
  VideoInspectionError,
  type DnsAddress,
  type ExternalServices,
  type RedirectRequest,
  type RedirectResponse,
  type VideoFormat,
  type VideoInspection,
} from './external-services.js';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function createProductionExternalServices(): ExternalServices {
  const resolveDns = async (hostname: string): Promise<readonly DnsAddress[]> => {
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.flatMap(({ address, family }): DnsAddress[] =>
      family === 4 || family === 6 ? [{ address, family }] : [],
    );
  };

  const requestRedirect = (request: RedirectRequest) => requestPinned(request);

  return {
    inspectVideo: (request) =>
      inspectWeiboVideo(request.url, request.signal, resolveDns, requestRedirect),
    now: Date.now,
    requestRedirect,
    resolveDns,
    runDownload: unavailable,
    runMerge: unavailable,
  };
}

async function requestPinned(request: RedirectRequest): Promise<RedirectResponse> {
  const approved = request.approvedAddresses[0];
  if (!approved) throw new Error('No approved destination address');

  return new Promise((resolve, reject) => {
    const transport = request.url.protocol === 'https:' ? https : http;
    const outgoing = transport.request(
      request.url,
      {
        headers: {
          'user-agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36',
          ...request.headers,
        },
        lookup: (_hostname, _options, callback) => {
          callback(null, approved.address, approved.family);
        },
        method: request.method ?? 'HEAD',
        signal: request.signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;

        response.on('data', (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_RESPONSE_BYTES) {
            outgoing.destroy(new Error('Upstream response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.once('end', () => {
          resolve({
            body: Buffer.concat(chunks).toString('utf8'),
            location: response.headers.location,
            statusCode: response.statusCode ?? 502,
          });
        });
      },
    );
    outgoing.once('error', reject);
    if (request.body) outgoing.write(request.body);
    outgoing.end();
  });
}

async function inspectWeiboVideo(
  sourceUrl: URL,
  signal: AbortSignal,
  resolveDns: ExternalServices['resolveDns'],
  request: ExternalServices['requestRedirect'],
): Promise<VideoInspection> {
  const sourceId = getSourceId(sourceUrl);
  let statusId = sourceId;

  if (sourceUrl.pathname.startsWith('/tv/show/')) {
    const componentUrl = new URL('https://weibo.com/tv/api/component');
    componentUrl.searchParams.set('page', `/tv/show/${sourceId}`);
    const body = `data=${encodeURIComponent(JSON.stringify({ Component_Play_Playinfo: { oid: sourceId } }))}`;
    const component = await requestWeiboJson(componentUrl, signal, resolveDns, request, {
      body,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: sourceUrl.href,
      },
      method: 'POST',
    });
    const componentStatusId = readString(
      readRecord(readRecord(component.data)?.Component_Play_Playinfo)?.mid,
    );
    if (!componentStatusId) throw new VideoInspectionError('upstream_failure');
    statusId = componentStatusId;
  }

  const statusUrl = new URL('https://weibo.com/ajax/statuses/show');
  statusUrl.searchParams.set('id', statusId);
  const status = await requestWeiboJson(statusUrl, signal, resolveDns, request, {
    headers: { referer: 'https://weibo.com/' },
    method: 'GET',
  });
  return parseInspection(status);
}

async function requestWeiboJson(
  url: URL,
  signal: AbortSignal,
  resolveDns: ExternalServices['resolveDns'],
  request: ExternalServices['requestRedirect'],
  options: Pick<RedirectRequest, 'body' | 'headers' | 'method'>,
): Promise<Record<string, unknown>> {
  const addresses = await resolveDns(url.hostname);
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new VideoInspectionError('upstream_failure');
  }

  const response = await request({
    ...options,
    approvedAddresses: addresses,
    signal,
    url,
  });
  if (response.statusCode >= 300 && response.statusCode < 400) {
    if (response.location?.includes('passport.weibo.com')) {
      throw new VideoInspectionError('login_required');
    }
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

async function unavailable(): Promise<never> {
  throw new Error('External operation is not configured');
}
