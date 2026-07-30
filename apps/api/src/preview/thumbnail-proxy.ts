import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import type { ExternalServices } from '../runtime/external-services.js';
import { requestPinnedRedirects } from '../runtime/pinned-redirects.js';

const MAX_REDIRECTS = 3;
const THUMBNAIL_TIMEOUT_MS = 10_000;
const THUMBNAIL_CACHE_TTL_MS = 5 * 60_000;
const THUMBNAIL_FAILURE_CACHE_TTL_MS = 10_000;
const THUMBNAIL_CACHE_MAX_ENTRIES = 32;
const THUMBNAIL_MAX_CONCURRENCY = 2;
const THUMBNAIL_MAX_PENDING = 32;
const THUMBNAIL_CAPACITY_WAIT_MS = 5_000;
const ALLOWED_CONTENT_TYPES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp']);

interface ThumbnailTokenPayload {
  expiresAt: number;
  url: string;
}

export interface ThumbnailProxyAccess {
  token: string;
  url: string;
}

export class ThumbnailProxyError extends Error {
  constructor(readonly failure: 'capacity' | 'invalid_token' | 'upstream_failure') {
    super(failure);
    this.name = 'ThumbnailProxyError';
  }
}

export function createThumbnailProxyAccess(
  thumbnailUrl: string,
  expiresAt: number,
  secret: string,
): ThumbnailProxyAccess {
  const url = parseAllowedThumbnailUrl(thumbnailUrl);
  const token = encryptToken({ expiresAt, url: url.href }, secret);
  return { token, url: `/api/thumbnails/${thumbnailRouteId(token)}` };
}

interface CachedThumbnail {
  body: Buffer;
  contentType: string;
  expiresAt: number;
}

export interface ThumbnailProxy {
  fetch(
    routeId: string,
    token: string,
    now: number,
    clientKey: string,
  ): Promise<{ body: Buffer; contentType: string }>;
}

export function createThumbnailProxy(
  externalServices: ExternalServices,
  secret: string,
  options: { capacityWaitMs?: number } = {},
): ThumbnailProxy {
  const cache = new Map<string, CachedThumbnail>();
  const failureCache = new Map<string, number>();
  const pending = new Map<string, Promise<CachedThumbnail>>();
  const capacityWaiters: Array<{ clientKey: string; grant: () => void }> = [];
  const reservedClients = new Set<string>();
  const capacityWaitMs = options.capacityWaitMs ?? THUMBNAIL_CAPACITY_WAIT_MS;
  let activeRequests = 0;

  const acquireCapacity = async (clientKey: string): Promise<void> => {
    if (reservedClients.has(clientKey)) throw new ThumbnailProxyError('capacity');
    if (activeRequests < THUMBNAIL_MAX_CONCURRENCY) {
      activeRequests += 1;
      reservedClients.add(clientKey);
      return;
    }
    if (capacityWaiters.length >= THUMBNAIL_MAX_PENDING) {
      throw new ThumbnailProxyError('capacity');
    }
    reservedClients.add(clientKey);
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        clientKey,
        grant: () => {
          clearTimeout(timeout);
          resolve();
        },
      };
      const timeout = setTimeout(() => {
        const index = capacityWaiters.indexOf(waiter);
        if (index === -1) return;
        capacityWaiters.splice(index, 1);
        reservedClients.delete(clientKey);
        reject(new ThumbnailProxyError('capacity'));
      }, capacityWaitMs);
      timeout.unref();
      capacityWaiters.push(waiter);
    });
  };
  const releaseCapacity = (clientKey: string): void => {
    reservedClients.delete(clientKey);
    const next = capacityWaiters.shift();
    if (next) next.grant();
    else activeRequests -= 1;
  };

  return {
    async fetch(routeId, token, now, clientKey) {
      if (thumbnailRouteId(token) !== routeId) throw new ThumbnailProxyError('invalid_token');
      const payload = decryptToken(token, secret);
      if (payload.expiresAt <= now) throw new ThumbnailProxyError('invalid_token');
      const url = parseAllowedThumbnailUrl(payload.url);
      removeExpiredEntries(cache, now);
      removeExpiredFailures(failureCache, now);

      const cached = cache.get(url.href);
      if (cached) {
        cache.delete(url.href);
        cache.set(url.href, cached);
        return cached;
      }
      if (failureCache.has(url.href)) throw new ThumbnailProxyError('upstream_failure');
      const existing = pending.get(url.href);
      if (existing) return existing;

      let acquiredCapacity = false;
      const request = acquireCapacity(clientKey)
        .then(() => {
          acquiredCapacity = true;
          return fetchUpstreamThumbnail(url, externalServices);
        })
        .then((thumbnail) => {
          const cachedThumbnail = {
            ...thumbnail,
            expiresAt: now + THUMBNAIL_CACHE_TTL_MS,
          };
          failureCache.delete(url.href);
          cache.set(url.href, cachedThumbnail);
          trimCache(cache);
          return cachedThumbnail;
        })
        .catch((error: unknown) => {
          if (error instanceof ThumbnailProxyError && error.failure === 'upstream_failure') {
            failureCache.delete(url.href);
            failureCache.set(
              url.href,
              Math.max(now, externalServices.now()) + THUMBNAIL_FAILURE_CACHE_TTL_MS,
            );
            trimFailureCache(failureCache);
          }
          throw error;
        })
        .finally(() => {
          if (acquiredCapacity) releaseCapacity(clientKey);
          pending.delete(url.href);
        });
      pending.set(url.href, request);
      return request;
    },
  };
}

export function thumbnailTokenCookieName(routeId: string): string {
  return `__Secure-thumbnail_token_${routeId}`;
}

async function fetchUpstreamThumbnail(
  initialUrl: URL,
  externalServices: ExternalServices,
): Promise<{ body: Buffer; contentType: string }> {
  try {
    const { response } = await requestPinnedRedirects({
      externalServices,
      initialUrl,
      maxRedirects: MAX_REDIRECTS,
      request: {
        headers: { referer: 'https://weibo.com/' },
        method: 'GET',
        responseType: 'bytes',
      },
      signal: AbortSignal.timeout(THUMBNAIL_TIMEOUT_MS),
      validateUrl: (url) => parseAllowedThumbnailUrl(url.href),
    });
    const contentType = response.contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (
      response.statusCode !== 200 ||
      !response.bodyBytes ||
      response.bodyBytes.length === 0 ||
      !contentType ||
      !ALLOWED_CONTENT_TYPES.has(contentType)
    ) {
      throw new ThumbnailProxyError('upstream_failure');
    }
    return { body: response.bodyBytes, contentType };
  } catch (error) {
    if (error instanceof ThumbnailProxyError) throw error;
    throw new ThumbnailProxyError('upstream_failure');
  }
}

function removeExpiredFailures(failureCache: Map<string, number>, now: number): void {
  for (const [url, expiresAt] of failureCache) {
    if (expiresAt <= now) failureCache.delete(url);
  }
}

function removeExpiredEntries(cache: Map<string, CachedThumbnail>, now: number): void {
  for (const [url, thumbnail] of cache) {
    if (thumbnail.expiresAt <= now) cache.delete(url);
  }
}

function trimCache(cache: Map<string, CachedThumbnail>): void {
  while (cache.size > THUMBNAIL_CACHE_MAX_ENTRIES) {
    const oldestUrl = cache.keys().next().value as string | undefined;
    if (!oldestUrl) return;
    cache.delete(oldestUrl);
  }
}

function trimFailureCache(failureCache: Map<string, number>): void {
  while (failureCache.size > THUMBNAIL_CACHE_MAX_ENTRIES) {
    const oldestUrl = failureCache.keys().next().value as string | undefined;
    if (!oldestUrl) return;
    failureCache.delete(oldestUrl);
  }
}

function parseAllowedThumbnailUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ThumbnailProxyError('upstream_failure');
  }
  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    !hostname.endsWith('.sinaimg.cn')
  ) {
    throw new ThumbnailProxyError('upstream_failure');
  }
  return url;
}

function encryptToken(payload: ThumbnailTokenPayload, secret: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', tokenKey(secret), nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return [nonce, ciphertext, cipher.getAuthTag()]
    .map((part) => part.toString('base64url'))
    .join('.');
}

function decryptToken(token: string, secret: string): ThumbnailTokenPayload {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      throw new ThumbnailProxyError('invalid_token');
    }
    const [noncePart, ciphertextPart, tagPart] = parts as [string, string, string];
    const decipher = createDecipheriv(
      'aes-256-gcm',
      tokenKey(secret),
      Buffer.from(noncePart, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertextPart, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    const payload = JSON.parse(plaintext) as Partial<ThumbnailTokenPayload>;
    if (
      typeof payload.expiresAt !== 'number' ||
      !Number.isFinite(payload.expiresAt) ||
      typeof payload.url !== 'string'
    ) {
      throw new ThumbnailProxyError('invalid_token');
    }
    return { expiresAt: payload.expiresAt, url: payload.url };
  } catch (error) {
    if (error instanceof ThumbnailProxyError) throw error;
    throw new ThumbnailProxyError('invalid_token');
  }
}

function tokenKey(secret: string): Buffer {
  return createHash('sha256').update(`thumbnail:${secret}`).digest();
}

function thumbnailRouteId(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 24);
}
