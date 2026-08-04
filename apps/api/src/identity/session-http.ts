import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { StructuredLogger } from '@ifnet/observability';

import { InvalidCredentialError, type IdentityModule } from './identity-module.js';
import type { MemberIdentity, RequestIdentity } from './model.js';
import type { SessionAttemptLimiter } from './session-attempt-limiter.js';

export interface IdentitySessionHttpDependencies {
  clientIpHash: (clientIp: string) => string;
  identity: IdentityModule;
  now: () => number;
  observability: StructuredLogger;
  sessionAttemptLimiter: SessionAttemptLimiter;
}

export function registerIdentitySessionRoutes(
  app: FastifyInstance,
  dependencies: IdentitySessionHttpDependencies,
): void {
  app.post<{ Body: { accessKey?: unknown } }>('/api/sessions', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isSameOrigin(request)) return sendInvalidOrigin(reply);

    let decision;
    try {
      decision = await dependencies.sessionAttemptLimiter.consume(request.ip, dependencies.now());
    } catch (error) {
      logUnavailable(dependencies, request.ip, error);
      return sendIdentityUnavailable(reply);
    }
    if (!decision.allowed) {
      const retryAfterSeconds = decision.retryAfterSeconds ?? 1;
      dependencies.observability.warn('identity.session_attempt_limited', {
        clientIpHash: dependencies.clientIpHash(request.ip),
        limit: decision.limit ?? 'unknown',
      });
      return reply
        .header('Retry-After', String(retryAfterSeconds))
        .code(429)
        .send({
          error: {
            code: 'SESSION_ATTEMPT_LIMIT',
            message: '登录尝试过于频繁，请稍后重试。',
            retryAfterSeconds,
          },
        });
    }

    try {
      const session = await dependencies.identity.createSession({
        accessKey: typeof request.body?.accessKey === 'string' ? request.body.accessKey : '',
        clientIp: request.ip,
        now: dependencies.now(),
      });
      dependencies.observability.info('identity.session_created', {
        clientIpHash: dependencies.clientIpHash(request.ip),
      });
      return reply
        .header('Set-Cookie', session.setCookie)
        .code(201)
        .send(memberSummary(session.identity));
    } catch (error) {
      if (error instanceof InvalidCredentialError) {
        dependencies.observability.warn('identity.session_rejected', {
          clientIpHash: dependencies.clientIpHash(request.ip),
        });
        return sendInvalidCredential(reply);
      }
      logUnavailable(dependencies, request.ip, error);
      return sendIdentityUnavailable(reply);
    }
  });

  app.get('/api/session', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const identity = await dependencies.identity.resolveRequest({
        clientIp: request.ip,
        cookieHeader: request.headers.cookie,
        now: dependencies.now(),
      });
      return reply.code(200).send(identitySummary(identity));
    } catch (error) {
      logUnavailable(dependencies, request.ip, error);
      return sendIdentityUnavailable(reply);
    }
  });

  app.delete('/api/session', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isSameOrigin(request)) return sendInvalidOrigin(reply);
    try {
      const result = await dependencies.identity.revokeSession({
        cookieHeader: request.headers.cookie,
        now: dependencies.now(),
      });
      dependencies.observability.info('identity.session_revoked', {
        clientIpHash: dependencies.clientIpHash(request.ip),
      });
      return reply.header('Set-Cookie', result.setCookie).code(204).send();
    } catch (error) {
      logUnavailable(dependencies, request.ip, error);
      return sendIdentityUnavailable(reply);
    }
  });
}

function isSameOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (!origin || !host) return false;
  try {
    const source = new URL(origin);
    const target = new URL(`${request.protocol}://${host}`);
    return origin === source.origin && source.origin === target.origin;
  } catch {
    return false;
  }
}

function identitySummary(identity: RequestIdentity) {
  return identity.kind === 'member' ? memberSummary(identity) : { kind: 'visitor' as const };
}

function memberSummary(identity: MemberIdentity) {
  return {
    displayName: identity.displayName,
    kind: identity.kind,
    memberId: identity.memberId,
    quotaProfileId: identity.quotaProfileId,
  };
}

function sendInvalidCredential(reply: FastifyReply) {
  return reply.code(401).send({
    error: { code: 'INVALID_CREDENTIAL', message: '访问密钥无效。' },
  });
}

function sendInvalidOrigin(reply: FastifyReply) {
  return reply.code(403).send({
    error: { code: 'INVALID_ORIGIN', message: '请求来源无效。' },
  });
}

function sendIdentityUnavailable(reply: FastifyReply) {
  return reply.code(503).send({
    error: { code: 'IDENTITY_UNAVAILABLE', message: '身份服务暂不可用，请稍后重试。' },
  });
}

function logUnavailable(
  dependencies: IdentitySessionHttpDependencies,
  clientIp: string,
  error: unknown,
): void {
  dependencies.observability.error('identity.session_unavailable', {
    clientIpHash: dependencies.clientIpHash(clientIp),
    errorName: error instanceof Error ? error.name : 'unknown',
  });
}
