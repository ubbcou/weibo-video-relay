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
        disk: { status: 'ok' },
        downloads: { status: 'ok' },
        redis: { status: 'ok' },
        worker: { status: 'ok' },
      }),
      externalServices: createFailClosedExternalServices(),
    });
    apps.push(app);

    const response = await app.inject({ method: 'GET', url: '/api/health/live' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'api' });
  });

  it('reports ready when Redis, downloads, disk admission, and the worker are available', async () => {
    const app = buildApp({
      checkReadiness: async () => ({
        disk: { status: 'ok' },
        downloads: { status: 'ok' },
        redis: { status: 'ok' },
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
        disk: { status: 'ok' },
        downloads: { status: 'ok' },
        redis: { status: 'ok' },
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
        disk: { status: 'unavailable' },
        downloads: { status: 'unavailable' },
        redis: { status: 'unavailable' },
        worker: { status: 'unavailable' },
      },
    });
    expect(response.body).not.toContain('secret');
  });
});
