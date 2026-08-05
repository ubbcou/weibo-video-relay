import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { StructuredLogger } from '@ifnet/observability';

import { createVisitorIdentity, type IdentityModule } from './identity-module.js';
import type { RequestIdentity } from './model.js';

declare module 'fastify' {
  interface FastifyRequest {
    requestIdentity: RequestIdentity | null;
  }
}

export function registerRequestIdentity(
  app: FastifyInstance,
  dependencies: {
    clientIpHash: (clientIp: string) => string;
    identity?: IdentityModule;
    now: () => number;
    observability: StructuredLogger;
    visitorSubjectSecret: string;
  },
): void {
  app.decorateRequest('requestIdentity', null);
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/health/')) return;

    try {
      request.requestIdentity = dependencies.identity
        ? await dependencies.identity.resolveRequest({
            clientIp: request.ip,
            cookieHeader: request.headers.cookie,
            now: dependencies.now(),
          })
        : createVisitorIdentity(request.ip, dependencies.visitorSubjectSecret);
    } catch (error) {
      dependencies.observability.error('identity.request_unavailable', {
        clientIpHash: dependencies.clientIpHash(request.ip),
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return reply
        .header('Cache-Control', 'no-store')
        .code(503)
        .send({
          error: { code: 'IDENTITY_UNAVAILABLE', message: '身份服务暂不可用，请稍后重试。' },
        });
    }
  });
}

export function requestIdentityOf(request: FastifyRequest): RequestIdentity {
  if (!request.requestIdentity) throw new Error('Request identity has not been resolved');
  return request.requestIdentity;
}
