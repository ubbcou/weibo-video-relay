import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

import type { ApiErrorResponse, PreviewErrorCode, PreviewSuccessResponse } from '@ifnet/contracts';

import {
  VideoInspectionError,
  type DnsAddress,
  type ExternalServices,
  type VideoFormat,
} from '../runtime/external-services.js';
import { resolvePublicAddresses, SafeDnsError } from '../runtime/safe-dns.js';
import { isWeiboVisitorRedirect } from '../runtime/weibo-inspector.js';

const MAX_BYTES = 500 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const PREVIEW_TIMEOUT_MS = 20_000;
const TOKEN_TTL_MS = 5 * 60 * 1000;
const ALLOWED_HOSTS = new Set([
  'm.weibo.cn',
  'video.weibo.com',
  'weibo.cn',
  'weibo.com',
  'www.weibo.com',
  't.cn',
]);

const ERROR_MESSAGES: Record<PreviewErrorCode, string> = {
  INVALID_URL: '请输入有效的微博视频链接。',
  UNSUPPORTED_PLATFORM: '目前仅支持公开微博视频链接。',
  UNSAFE_ADDRESS: '该地址未通过安全检查。',
  TOO_MANY_REDIRECTS: '链接重定向次数过多，请使用最终的微博链接。',
  LOGIN_REQUIRED: '该视频需要登录后访问，暂不支持解析。',
  PRIVATE_VIDEO: '该视频不是公开内容，暂不支持解析。',
  NO_SUPPORTED_FORMAT: '没有找到可用的 MP4 视频格式。',
  VIDEO_TOO_LARGE: '该视频的可用格式均超过 500 MB，无法生成下载文件。',
  UPSTREAM_FAILURE: '微博视频解析暂时失败，请稍后重试。',
};

interface CreatePreviewOptions {
  externalServices: ExternalServices;
  rawUrl: unknown;
  tokenSecret: string;
}

type PreviewResult =
  | { body: PreviewSuccessResponse; statusCode: 200 }
  | { body: ApiErrorResponse; statusCode: 400 | 403 | 422 | 502 };

class PreviewError extends Error {
  constructor(
    readonly code: PreviewErrorCode,
    readonly statusCode: 400 | 403 | 422 | 502,
  ) {
    super(ERROR_MESSAGES[code]);
  }
}

export async function createPreview(options: CreatePreviewOptions): Promise<PreviewResult> {
  try {
    const url = parseInputUrl(options.rawUrl);
    const signal = AbortSignal.timeout(PREVIEW_TIMEOUT_MS);
    const { addresses, finalUrl } = await followRedirects(url, options.externalServices, signal);
    extractVideoId(finalUrl);
    const inspection = await inspectVideo(options.externalServices, finalUrl, addresses, signal);
    const selected = selectFormat(inspection.formats);
    const expiresAt = options.externalServices.now() + TOKEN_TTL_MS;
    const previewToken = signPreviewToken(
      {
        expiresAt,
        formatId: selected.formatId,
        mediaUrl: selected.mediaUrl,
        sourceUrl: finalUrl.href,
        videoId: inspection.videoId,
      },
      options.tokenSecret,
    );

    return {
      body: {
        canCreateTask: true,
        durationSeconds: inspection.durationSeconds,
        estimatedBytes: selected.estimatedBytes,
        previewToken,
        previewTokenExpiresAt: new Date(expiresAt).toISOString(),
        resolution: `${selected.width}×${selected.height}`,
        selectedFormat: selected.formatId,
        sizeKnown: selected.estimatedBytes !== null,
        thumbnailUrl: inspection.thumbnailUrl,
        title: inspection.title,
        videoId: inspection.videoId,
      },
      statusCode: 200,
    };
  } catch (error) {
    const previewError = normalizeError(error);
    return {
      body: { error: { code: previewError.code, message: previewError.message } },
      statusCode: previewError.statusCode,
    };
  }
}

function parseInputUrl(rawUrl: unknown): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new PreviewError('INVALID_URL', 400);
  }

  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new PreviewError('INVALID_URL', 400);
  }

  validateUrl(url);
  return url;
}

function validateUrl(url: URL): void {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    isIP(hostname) !== 0
  ) {
    throw new PreviewError('INVALID_URL', 400);
  }

  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) {
    throw new PreviewError('UNSUPPORTED_PLATFORM', 400);
  }
}

async function followRedirects(
  initialUrl: URL,
  externalServices: ExternalServices,
  signal: AbortSignal,
): Promise<{ addresses: readonly DnsAddress[]; finalUrl: URL }> {
  let currentUrl = initialUrl;

  for (let redirectCount = 0; ; redirectCount += 1) {
    validateUrl(currentUrl);
    const addresses = await resolveSafeAddresses(externalServices, currentUrl.hostname);
    const response = await externalServices.requestPinnedHttp({
      approvedAddresses: addresses,
      signal,
      url: currentUrl,
    });

    if (response.statusCode < 300 || response.statusCode >= 400) {
      if (response.statusCode < 200 || response.statusCode >= 400) {
        throw new PreviewError('UPSTREAM_FAILURE', 502);
      }
      return { addresses, finalUrl: currentUrl };
    }

    if (!response.location) throw new PreviewError('UPSTREAM_FAILURE', 502);
    if (isWeiboVisitorRedirect(response.location, currentUrl)) {
      return { addresses, finalUrl: currentUrl };
    }
    if (redirectCount >= MAX_REDIRECTS) {
      throw new PreviewError('TOO_MANY_REDIRECTS', 400);
    }

    currentUrl = new URL(response.location, currentUrl);
  }
}

async function resolveSafeAddresses(
  externalServices: ExternalServices,
  hostname: string,
): Promise<readonly DnsAddress[]> {
  try {
    return await resolvePublicAddresses(externalServices.resolveDns, hostname);
  } catch (error) {
    if (error instanceof SafeDnsError && error.failure === 'unsafe_address') {
      throw new PreviewError('UNSAFE_ADDRESS', 403);
    }
    throw new PreviewError('UPSTREAM_FAILURE', 502);
  }
}

function extractVideoId(url: URL): string {
  const path = url.pathname.split('/').filter(Boolean);
  let videoId: string | undefined;

  if (path[0] === 'tv' && path[1] === 'show') videoId = path[2];
  else if (path[0] === 'show') videoId = url.searchParams.get('fid') ?? undefined;
  else if (['detail', 'status', 'statuses'].includes(path[0] ?? '')) videoId = path[1];
  else if (path.length === 2 && /^\d+$/.test(path[0] ?? '')) videoId = path[1];

  if (!videoId || !/^[A-Za-z0-9:_-]+$/.test(videoId)) {
    throw new PreviewError('INVALID_URL', 400);
  }
  return videoId;
}

async function inspectVideo(
  externalServices: ExternalServices,
  url: URL,
  approvedAddresses: readonly DnsAddress[],
  signal: AbortSignal,
) {
  try {
    return await externalServices.inspectVideo({ approvedAddresses, signal, url });
  } catch (error) {
    if (error instanceof VideoInspectionError) {
      if (error.failure === 'login_required') throw new PreviewError('LOGIN_REQUIRED', 422);
      if (error.failure === 'private_video') throw new PreviewError('PRIVATE_VIDEO', 422);
      if (error.failure === 'unsafe_address') throw new PreviewError('UNSAFE_ADDRESS', 403);
    }
    throw new PreviewError('UPSTREAM_FAILURE', 502);
  }
}

function selectFormat(formats: readonly VideoFormat[]): VideoFormat {
  const mp4Formats = formats
    .filter((format) => format.container.toLowerCase() === 'mp4')
    .sort((left, right) => right.height - left.height || right.width - left.width);
  if (mp4Formats.length === 0) throw new PreviewError('NO_SUPPORTED_FORMAT', 422);

  const selected = mp4Formats.find(
    (format) => format.estimatedBytes === null || format.estimatedBytes <= MAX_BYTES,
  );
  if (!selected) throw new PreviewError('VIDEO_TOO_LARGE', 422);
  return selected;
}

function signPreviewToken(payload: object, secret: string): string {
  const nonce = randomBytes(12);
  const key = createHash('sha256').update(secret).digest();
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return [nonce, ciphertext, cipher.getAuthTag()]
    .map((part) => part.toString('base64url'))
    .join('.');
}

function normalizeError(error: unknown): PreviewError {
  if (error instanceof PreviewError) return error;
  return new PreviewError('UPSTREAM_FAILURE', 502);
}
