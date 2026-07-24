import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import Fastify, { type FastifyInstance } from 'fastify';

import type { PreviewQuota, PreviewSuccessResponse, ReadyHealthResponse } from '@ifnet/contracts';

import type { ExternalServices } from './runtime/external-services.js';
import {
  PREVIEW_CACHE_TTL_MS,
  PREVIEW_RESOLUTION_TIMEOUT_MS,
} from './preview/preview-constants.js';
import {
  createPreview,
  createPreviewFromCache,
  type CachedPreview,
} from './preview/create-preview.js';
import {
  createMemoryPreviewProtectionStore,
  type PreviewProtectionStore,
} from './preview/preview-protection.js';

export interface AppDependencies {
  checkReadiness: () => Promise<ReadyHealthResponse['checks']>;
  externalServices: ExternalServices;
  logger?: boolean;
  previewProtection?: PreviewProtectionStore;
  previewTokenSecret?: string;
}

export function buildApp(dependencies: AppDependencies): FastifyInstance {
  const app = Fastify({ logger: dependencies.logger ?? false, trustProxy: 1 });
  const previewProtection = dependencies.previewProtection ?? createMemoryPreviewProtectionStore();
  app.decorate('externalServices', dependencies.externalServices);

  app.get('/api/health/live', async () => ({
    service: 'api' as const,
    status: 'ok' as const,
  }));

  app.get('/api/health/ready', async (_request, reply) => {
    let checks: ReadyHealthResponse['checks'];

    try {
      checks = await dependencies.checkReadiness();
    } catch {
      checks = {
        redis: { status: 'unavailable' },
        storage: { status: 'unavailable' },
        worker: { status: 'unavailable' },
      };
    }

    const ready = Object.values(checks).every((check) => check.status === 'ok');

    return reply.code(ready ? 200 : 503).send({
      checks,
      status: ready ? ('ready' as const) : ('not_ready' as const),
    });
  });

  app.post<{ Body: { url?: unknown } }>('/api/previews', async (request, reply) => {
    const now = dependencies.externalServices.now();
    const quota = await previewProtection.consumeQuota(request.ip, now);
    if (!quota.allowed) {
      const minuteLimited = quota.limit === 'minute';
      const retryAfterSeconds = quota.retryAfterSeconds ?? 1;
      return reply
        .header('Retry-After', String(retryAfterSeconds))
        .code(429)
        .send({
          error: {
            code: minuteLimited ? 'PREVIEW_MINUTE_LIMIT' : 'PREVIEW_DAILY_LIMIT',
            message: minuteLimited
              ? '解析请求过于频繁，请稍后重试。'
              : '今天的解析次数已用完，请在额度重置后重试。',
            retryAfterSeconds,
          },
          quota: quota.quota,
        });
    }

    const tokenSecret = dependencies.previewTokenSecret ?? 'development-preview-token-secret';
    const cacheKey = normalizePreviewUrl(request.body?.url);
    const cachedPreview = await previewProtection.getCachedPreview(cacheKey, now);
    if (cachedPreview) {
      return reply
        .code(200)
        .send(createCachedPreviewResponse(cachedPreview, now, tokenSecret, quota.quota));
    }

    const leaseId = randomUUID();
    let acquisition = await previewProtection.tryAcquireResolution(cacheKey, leaseId, now);
    for (let attempt = 0; acquisition === 'waiting' && attempt < 800; attempt += 1) {
      await delay(25);
      const currentTime = dependencies.externalServices.now();
      const completedPreview = await previewProtection.getCachedPreview(cacheKey, currentTime);
      if (completedPreview) {
        return reply
          .code(200)
          .send(
            createCachedPreviewResponse(completedPreview, currentTime, tokenSecret, quota.quota),
          );
      }
      acquisition = await previewProtection.tryAcquireResolution(cacheKey, leaseId, currentTime);
    }
    if (acquisition !== 'acquired') {
      return reply
        .header('Retry-After', '1')
        .code(503)
        .send({
          error: {
            code: 'PREVIEW_CAPACITY',
            message: '当前解析请求较多，请稍后重试。',
            retryAfterSeconds: 1,
          },
          quota: quota.quota,
        });
    }

    try {
      const acquiredAt = dependencies.externalServices.now();
      const acquiredCachedPreview = await previewProtection.getCachedPreview(cacheKey, acquiredAt);
      if (acquiredCachedPreview) {
        return reply
          .code(200)
          .send(
            createCachedPreviewResponse(
              acquiredCachedPreview,
              acquiredAt,
              tokenSecret,
              quota.quota,
            ),
          );
      }

      const abortController = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => {
          resolve(undefined);
          abortController.abort(new Error('Preview resolution timed out'));
        }, PREVIEW_RESOLUTION_TIMEOUT_MS);
      });
      const result = await Promise.race([
        createPreview({
          externalServices: dependencies.externalServices,
          rawUrl: request.body?.url,
          signal: abortController.signal,
          tokenSecret,
        }),
        timedOut,
      ]).finally(() => clearTimeout(timeout));
      if (!result) {
        return reply.code(504).send({
          error: {
            code: 'PREVIEW_TIMEOUT',
            message: '微博视频解析超时，请重试。',
          },
          quota: quota.quota,
        });
      }
      if (result.statusCode === 200) {
        await previewProtection.setCachedPreview(
          cacheKey,
          result.cachedPreview,
          dependencies.externalServices.now() + PREVIEW_CACHE_TTL_MS,
        );
      }

      return reply.code(result.statusCode).send({ ...result.body, quota: quota.quota });
    } finally {
      await previewProtection.releaseResolution(cacheKey, leaseId);
    }
  });

  return app;
}

function createCachedPreviewResponse(
  preview: CachedPreview,
  now: number,
  tokenSecret: string,
  quota: PreviewQuota,
): PreviewSuccessResponse {
  return { ...createPreviewFromCache(preview, now, tokenSecret), quota };
}

function normalizePreviewUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return String(rawUrl);

  try {
    const url = new URL(rawUrl.trim());
    url.hash = '';
    url.searchParams.sort();
    return url.href;
  } catch {
    return rawUrl.trim();
  }
}
