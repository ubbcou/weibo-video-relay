import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';

import {
  millisecondsUntilNextShanghaiDay,
  type DownloadTaskResponse,
  type PreviewQuota,
  type ReadyHealthResponse,
} from '@ifnet/contracts';
import { fingerprintIp, noopLogger, type StructuredLogger } from '@ifnet/observability';

import type { ExternalServices } from './runtime/external-services.js';
import type { DownloadTaskService } from './download/task-service.js';
import { DownloadAdmissionError } from './download/task-service.js';
import {
  PREVIEW_CACHE_TTL_MS,
  PREVIEW_RESOLUTION_TIMEOUT_MS,
} from './preview/preview-constants.js';
import {
  createPreview,
  createPreviewFromCache,
  type CachedPreview,
  type PreviewResponse,
} from './preview/create-preview.js';
import {
  createMemoryPreviewProtectionStore,
  type PreviewProtectionStore,
} from './preview/preview-protection.js';
import {
  createThumbnailProxy,
  ThumbnailProxyError,
  thumbnailTokenCookieName,
} from './preview/thumbnail-proxy.js';
import { PreviewTokenError, verifyPreviewToken } from './preview/preview-token.js';
import { DEFAULT_VISITOR_SUBJECT_SECRET, type IdentityModule } from './identity/identity-module.js';
import { registerRequestIdentity, requestIdentityOf } from './identity/request-identity-http.js';
import { registerIdentitySessionRoutes } from './identity/session-http.js';
import {
  createMemorySessionAttemptLimiter,
  type SessionAttemptLimiter,
} from './identity/session-attempt-limiter.js';
import type { QuotaPolicy } from './runtime/privileged-quota.js';

const TASK_COOKIE_MAX_AGE_SECONDS = 2 * 24 * 60 * 60;

export interface AppDependencies {
  checkReadiness: () => Promise<ReadyHealthResponse['checks']>;
  externalServices: ExternalServices;
  identity?: IdentityModule;
  logIpSecret?: string;
  observability?: StructuredLogger;
  downloadTasks?: DownloadTaskService;
  previewProtection?: PreviewProtectionStore;
  previewTokenSecret?: string;
  quotaPolicy?: QuotaPolicy;
  sessionAttemptLimiter?: SessionAttemptLimiter;
  visitorSubjectSecret?: string;
}

export function buildApp(dependencies: AppDependencies): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: 1 });
  const previewProtection = dependencies.previewProtection ?? createMemoryPreviewProtectionStore();
  const observability = dependencies.observability ?? noopLogger;
  const logIpSecret = dependencies.logIpSecret ?? 'development-log-ip-secret';
  const visitorSubjectSecret = dependencies.visitorSubjectSecret ?? DEFAULT_VISITOR_SUBJECT_SECRET;
  const clientIpHash = (ip: string) => fingerprintIp(ip, logIpSecret);
  const tokenSecret = dependencies.previewTokenSecret ?? 'development-preview-token-secret';
  const thumbnailProxy = createThumbnailProxy(dependencies.externalServices, tokenSecret);
  const quotaPolicy = dependencies.quotaPolicy;
  app.decorate('externalServices', dependencies.externalServices);

  registerRequestIdentity(app, {
    clientIpHash,
    identity: dependencies.identity,
    now: dependencies.externalServices.now,
    observability,
    visitorSubjectSecret,
  });

  if (dependencies.identity) {
    registerIdentitySessionRoutes(app, {
      clientIpHash,
      identity: dependencies.identity,
      now: dependencies.externalServices.now,
      observability,
      sessionAttemptLimiter:
        dependencies.sessionAttemptLimiter ?? createMemorySessionAttemptLimiter(),
    });
  }

  if (dependencies.downloadTasks) {
    app.addHook('onReady', async () => dependencies.downloadTasks?.start());
    app.addHook('onClose', async () => dependencies.downloadTasks?.close());
  }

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
        disk: { status: 'unavailable' },
        downloads: { status: 'unavailable' },
        redis: { status: 'unavailable' },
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
    const identity = requestIdentityOf(request);
    const quota = await previewProtection.consumeQuota(
      identity.usageSubject,
      now,
      quotaPolicy?.resolvePreviewRateLimits(identity),
    );
    if (!quota.allowed) {
      const minuteLimited = quota.limit === 'minute';
      const retryAfterSeconds = quota.retryAfterSeconds ?? 1;
      observability.warn('preview.rate_limited', {
        clientIpHash: clientIpHash(request.ip),
        limit: minuteLimited ? 'minute' : 'daily',
        retryAfterSeconds,
      });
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

    const cacheKey = normalizePreviewUrl(request.body?.url);
    const cachedPreview = await previewProtection.getCachedPreview(cacheKey, now);
    if (cachedPreview) {
      return sendCachedPreviewResponse(reply, cachedPreview, now, tokenSecret, quota.quota);
    }

    const leaseId = randomUUID();
    let acquisition = await previewProtection.tryAcquireResolution(cacheKey, leaseId, now);
    for (let attempt = 0; acquisition === 'waiting' && attempt < 800; attempt += 1) {
      await delay(25);
      const currentTime = dependencies.externalServices.now();
      const completedPreview = await previewProtection.getCachedPreview(cacheKey, currentTime);
      if (completedPreview) {
        return sendCachedPreviewResponse(
          reply,
          completedPreview,
          currentTime,
          tokenSecret,
          quota.quota,
        );
      }
      acquisition = await previewProtection.tryAcquireResolution(cacheKey, leaseId, currentTime);
    }
    if (acquisition !== 'acquired') {
      observability.warn('preview.capacity_rejected', {
        clientIpHash: clientIpHash(request.ip),
      });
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
        return sendCachedPreviewResponse(
          reply,
          acquiredCachedPreview,
          acquiredAt,
          tokenSecret,
          quota.quota,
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
        observability.warn('preview.timed_out', {
          clientIpHash: clientIpHash(request.ip),
        });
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
        return sendPreviewResponse(reply, result.body, quota.quota);
      }

      return reply.code(result.statusCode).send({ ...result.body, quota: quota.quota });
    } finally {
      await previewProtection.releaseResolution(cacheKey, leaseId);
    }
  });

  app.get<{ Params: { routeId: string } }>('/api/thumbnails/:routeId', async (request, reply) => {
    const token = readCookie(
      request.headers.cookie,
      thumbnailTokenCookieName(request.params.routeId),
    );
    try {
      const thumbnail = await thumbnailProxy.fetch(
        request.params.routeId,
        token ?? '',
        dependencies.externalServices.now(),
        clientIpHash(request.ip),
      );
      return reply
        .header('Cache-Control', 'private, max-age=300')
        .type(thumbnail.contentType)
        .send(thumbnail.body);
    } catch (error) {
      const invalidToken =
        error instanceof ThumbnailProxyError && error.failure === 'invalid_token';
      const capacity = error instanceof ThumbnailProxyError && error.failure === 'capacity';
      if (capacity) {
        observability.warn('thumbnail.capacity_rejected', {
          clientIpHash: clientIpHash(request.ip),
        });
        return reply.header('Retry-After', '1').code(503).send();
      }
      if (!invalidToken) {
        observability.warn('thumbnail.upstream_failed', {
          clientIpHash: clientIpHash(request.ip),
        });
      }
      return reply.code(invalidToken ? 404 : 502).send();
    }
  });

  app.post<{ Body: { previewToken?: unknown } }>('/api/tasks', async (request, reply) => {
    if (!dependencies.downloadTasks) {
      return sendDownloadUnavailable(reply);
    }

    try {
      if (typeof request.body?.previewToken !== 'string') throw new PreviewTokenError('invalid');
      const now = dependencies.externalServices.now();
      const preview = verifyPreviewToken(request.body.previewToken, tokenSecret, now);
      const identity = requestIdentityOf(request);
      const task = await dependencies.downloadTasks.createTask({
        now,
        ownerSubject: identity.taskOwner,
        preview,
        rateLimits: quotaPolicy?.resolveDownloadRateLimits(identity),
        usageSubject: identity.usageSubject,
      });
      observability.info('task.created', {
        clientIpHash: clientIpHash(request.ip),
        taskId: task.taskId,
      });
      return reply
        .header(
          'Set-Cookie',
          createTaskTokenCookie(task.taskId, task.taskToken, TASK_COOKIE_MAX_AGE_SECONDS),
        )
        .code(201)
        .send({ quota: task.quota, status: task.status, taskId: task.taskId });
    } catch (error) {
      if (error instanceof PreviewTokenError) {
        const expired = error.failure === 'expired';
        return reply.code(401).send({
          error: {
            code: expired ? 'PREVIEW_TOKEN_EXPIRED' : 'INVALID_PREVIEW_TOKEN',
            message: expired ? '预览已过期，请重新解析视频。' : '预览凭证无效，请重新解析视频。',
          },
        });
      }
      if (error instanceof DownloadAdmissionError) {
        observability.warn('task.admission_rejected', {
          clientIpHash: clientIpHash(request.ip),
          limit: error.decision.limit,
        });
        return sendDownloadAdmissionError(reply, error);
      }
      observability.error('task.creation_failed', {
        clientIpHash: clientIpHash(request.ip),
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return sendDownloadUnavailable(reply);
    }
  });

  app.get('/api/tasks/quota', async (request, reply) => {
    if (!dependencies.downloadTasks) return sendDownloadUnavailable(reply);
    try {
      const identity = requestIdentityOf(request);
      return reply.code(200).send(
        await dependencies.downloadTasks.getQuota({
          now: dependencies.externalServices.now(),
          rateLimits: quotaPolicy?.resolveDownloadRateLimits(identity),
          usageSubject: identity.usageSubject,
        }),
      );
    } catch {
      return sendDownloadUnavailable(reply);
    }
  });

  app.get<{ Params: { taskId: string } }>('/api/tasks/:taskId', async (request, reply) => {
    if (!dependencies.downloadTasks) {
      return sendDownloadUnavailable(reply);
    }
    const taskToken = readTaskToken(
      request.headers.authorization,
      request.headers.cookie,
      request.params.taskId,
    );
    if (!taskToken) return sendTaskUnauthorized(reply);

    const task = await dependencies.downloadTasks.getTask({
      now: dependencies.externalServices.now(),
      ownerSubject: requestIdentityOf(request).taskOwner,
      taskId: request.params.taskId,
      taskToken,
    });
    if (!task) return sendTaskUnauthorized(reply);
    const maxAge = taskCookieMaxAge(task, dependencies.externalServices.now());
    reply.header('Set-Cookie', createTaskTokenCookie(request.params.taskId, taskToken, maxAge));
    return reply.code(200).send(task);
  });

  app.delete<{ Params: { taskId: string } }>('/api/tasks/:taskId', async (request, reply) => {
    if (!dependencies.downloadTasks) {
      return sendDownloadUnavailable(reply);
    }
    const taskToken = readTaskToken(
      request.headers.authorization,
      request.headers.cookie,
      request.params.taskId,
    );
    if (!taskToken) return sendTaskUnauthorized(reply);

    const result = await dependencies.downloadTasks.cancelTask({
      now: dependencies.externalServices.now(),
      ownerSubject: requestIdentityOf(request).taskOwner,
      taskId: request.params.taskId,
      taskToken,
    });
    if (!result) return sendTaskUnauthorized(reply);
    if (result === 'not-cancellable') {
      observability.warn('task.cancel_rejected', { taskId: request.params.taskId });
      return reply.code(409).send({
        error: { code: 'TASK_NOT_CANCELLABLE', message: '当前任务状态不允许取消。' },
      });
    }
    if (result === 'cancellation-pending') {
      observability.warn('task.cancel_pending', { taskId: request.params.taskId });
      return reply.code(503).send({
        error: {
          code: 'TASK_CANCELLATION_PENDING',
          message: '取消请求已提交，正在等待清理，请稍后查看任务状态。',
        },
      });
    }
    observability.info('task.cancelled', { taskId: request.params.taskId });
    return reply
      .header(
        'Set-Cookie',
        createTaskTokenCookie(
          request.params.taskId,
          taskToken,
          taskCookieMaxAge(result, dependencies.externalServices.now()),
        ),
      )
      .code(200)
      .send(result);
  });

  app.get<{ Params: { taskId: string } }>('/api/tasks/:taskId/download', async (request, reply) => {
    if (!dependencies.downloadTasks) {
      return sendDownloadUnavailable(reply);
    }
    const taskToken = readTaskToken(
      request.headers.authorization,
      request.headers.cookie,
      request.params.taskId,
    );
    if (!taskToken) return sendTaskUnauthorized(reply);

    const download = await dependencies.downloadTasks.authorizeDownload({
      now: dependencies.externalServices.now(),
      ownerSubject: requestIdentityOf(request).taskOwner,
      taskId: request.params.taskId,
      taskToken,
    });
    if (!download) return sendTaskUnauthorized(reply);

    return reply
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', createContentDisposition(download.fileName))
      .header('Content-Type', 'video/mp4')
      .header('X-Accel-Redirect', download.internalPath)
      .code(200)
      .send();
  });

  return app;
}

function readBearerToken(authorization: string | undefined): string | undefined {
  const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/);
  return match?.[1];
}

function readTaskToken(
  authorization: string | undefined,
  cookie: string | undefined,
  taskId: string,
): string | undefined {
  return readBearerToken(authorization) ?? readTaskTokenCookie(cookie, taskId);
}

function readTaskTokenCookie(cookie: string | undefined, taskId: string): string | undefined {
  return readCookie(cookie, taskTokenCookieName(taskId));
}

function readCookie(cookie: string | undefined, cookieName: string): string | undefined {
  return cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`))
    ?.slice(cookieName.length + 1);
}

function createTaskTokenCookie(taskId: string, taskToken: string, maxAge: number): string {
  return `${taskTokenCookieName(taskId)}=${taskToken}; HttpOnly; Secure; SameSite=Strict; Path=/api/tasks/${taskId}; Max-Age=${maxAge}`;
}

function taskCookieMaxAge(task: DownloadTaskResponse, now: number): number {
  if (task.status === 'expired') return 0;
  if (task.status === 'completed') {
    return Math.max(0, Math.ceil((Date.parse(task.expiresAt) - now) / 1_000));
  }
  if (task.status === 'cancelled' || task.status === 'failed') {
    return Math.max(1, Math.ceil(millisecondsUntilNextShanghaiDay(now) / 1_000));
  }
  return TASK_COOKIE_MAX_AGE_SECONDS;
}

function taskTokenCookieName(taskId: string): string {
  return `__Secure-task_token_${taskId}`;
}

function createContentDisposition(fileName: string): string {
  const encoded = encodeURIComponent(fileName).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="weibo-video.mp4"; filename*=UTF-8''${encoded}`;
}

function sendTaskUnauthorized(reply: FastifyReply) {
  return reply.code(401).send({
    error: { code: 'TASK_UNAUTHORIZED', message: '任务授权无效或已过期。' },
  });
}

function sendDownloadUnavailable(reply: FastifyReply) {
  return reply.code(503).send({
    error: { code: 'DOWNLOAD_QUEUE_UNAVAILABLE', message: '下载服务暂不可用，请稍后重试。' },
  });
}

function sendDownloadAdmissionError(reply: FastifyReply, error: DownloadAdmissionError) {
  const { decision } = error;
  const response = {
    daily: {
      code: 'TASK_DAILY_LIMIT',
      message: '今天的下载任务次数已用完，请在额度重置后重试。',
      statusCode: 429,
    },
    global_bytes: {
      code: 'DOWNLOAD_GLOBAL_BYTES_LIMIT',
      message: '今日全局生成额度已用完，请在额度重置后重试。',
      statusCode: 503,
    },
    global_queue: {
      code: 'DOWNLOAD_QUEUE_FULL',
      message: '当前下载队列已满，请稍后重试。',
      statusCode: 503,
    },
    disk_pressure: {
      code: 'DOWNLOAD_DISK_PRESSURE',
      message: '服务器磁盘压力较高，暂不接受新任务，请稍后重试。',
      statusCode: 503,
    },
    subject_queue: {
      code: 'TASK_SUBJECT_QUEUE_LIMIT',
      message: '你已有两个任务正在排队，请稍后重试。',
      statusCode: 429,
    },
    minute: {
      code: 'TASK_MINUTE_LIMIT',
      message: '下载任务创建过于频繁，请稍后重试。',
      statusCode: 429,
    },
    storage_capacity: {
      code: 'DOWNLOAD_STORAGE_FULL',
      message: '下载文件存储空间暂时不足，请等待文件清理后重试。',
      statusCode: 503,
    },
  } as const;
  const selected = response[decision.limit];
  return reply
    .header('Retry-After', String(decision.retryAfterSeconds))
    .code(selected.statusCode)
    .send({
      error: {
        code: selected.code,
        message: selected.message,
        retryAfterSeconds: decision.retryAfterSeconds,
      },
      quota: decision.quota,
    });
}

function sendCachedPreviewResponse(
  reply: FastifyReply,
  preview: CachedPreview,
  now: number,
  tokenSecret: string,
  quota: PreviewQuota,
): FastifyReply {
  try {
    return sendPreviewResponse(reply, createPreviewFromCache(preview, now, tokenSecret), quota);
  } catch {
    return reply.code(502).send({
      error: {
        code: 'UPSTREAM_FAILURE',
        message: '微博视频解析暂时失败，请稍后重试。',
      },
      quota,
    });
  }
}

function sendPreviewResponse(
  reply: FastifyReply,
  preview: PreviewResponse,
  quota: PreviewQuota,
): FastifyReply {
  const { thumbnailToken, ...body } = preview;
  const routeId = body.thumbnailUrl.split('/').at(-1) ?? '';
  return reply
    .header(
      'Set-Cookie',
      `${thumbnailTokenCookieName(routeId)}=${thumbnailToken}; HttpOnly; Secure; SameSite=Strict; Path=${body.thumbnailUrl}; Max-Age=300`,
    )
    .code(200)
    .send({ ...body, quota });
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
