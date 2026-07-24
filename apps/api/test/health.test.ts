import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { createFailClosedExternalServices } from '../src/runtime/external-services.js';

const apps: Array<ReturnType<typeof buildApp>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('health HTTP API', () => {
  it('reports that the API process is alive', async () => {
    const app = buildApp({
      checkReadiness: async () => ({
        redis: { status: 'ok' },
        storage: { status: 'ok' },
        worker: { status: 'ok' },
      }),
      externalServices: createFailClosedExternalServices(),
    });
    apps.push(app);

    const response = await app.inject({ method: 'GET', url: '/api/health/live' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'api' });
  });

  it('reports ready when Redis, storage, and the worker are available', async () => {
    const app = buildApp({
      checkReadiness: async () => ({
        redis: { status: 'ok' },
        storage: { status: 'ok' },
        worker: { status: 'ok' },
      }),
      externalServices: createFailClosedExternalServices(),
    });
    apps.push(app);

    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: 'ready',
      checks: {
        redis: { status: 'ok' },
        storage: { status: 'ok' },
        worker: { status: 'ok' },
      },
    });
  });

  it('fails closed without exposing dependency errors', async () => {
    const app = buildApp({
      checkReadiness: async () => {
        throw new Error('redis://secret@example.internal');
      },
      externalServices: createFailClosedExternalServices(),
    });
    apps.push(app);

    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: 'not_ready',
      checks: {
        redis: { status: 'unavailable' },
        storage: { status: 'unavailable' },
        worker: { status: 'unavailable' },
      },
    });
    expect(response.body).not.toContain('secret');
  });
});
