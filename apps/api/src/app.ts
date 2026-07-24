import Fastify, { type FastifyInstance } from 'fastify';

import type { ReadyHealthResponse } from '@ifnet/contracts';

import type { ExternalServices } from './runtime/external-services.js';
import { createPreview } from './preview/create-preview.js';

export interface AppDependencies {
  checkReadiness: () => Promise<ReadyHealthResponse['checks']>;
  externalServices: ExternalServices;
  logger?: boolean;
  previewTokenSecret?: string;
}

export function buildApp(dependencies: AppDependencies): FastifyInstance {
  const app = Fastify({ logger: dependencies.logger ?? false });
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
    const result = await createPreview({
      externalServices: dependencies.externalServices,
      rawUrl: request.body?.url,
      tokenSecret: dependencies.previewTokenSecret ?? 'development-preview-token-secret',
    });

    return reply.code(result.statusCode).send(result.body);
  });

  return app;
}
