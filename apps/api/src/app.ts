import Fastify, { type FastifyInstance } from 'fastify';

import type { ReadyHealthResponse } from '@ifnet/contracts';

import type { ExternalServices } from './runtime/external-services.js';

export interface AppDependencies {
  checkReadiness: () => Promise<ReadyHealthResponse['checks']>;
  externalServices: ExternalServices;
  logger?: boolean;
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

  return app;
}
