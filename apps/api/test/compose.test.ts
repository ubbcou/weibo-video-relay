import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

describe('Docker Compose degradation boundary', () => {
  it('starts the public edge without waiting for download-admission readiness', async () => {
    const compose = await readFile(new URL('../../../compose.yaml', import.meta.url), 'utf8');
    const edgeService = compose.match(/\n  edge:\n([\s\S]*?)\n  api:\n/)?.[1];

    expect(edgeService).toContain('condition: service_started');
    expect(edgeService).not.toContain('condition: service_healthy');
  });

  it('persists Redis state and gives core services bounded health and restart recovery', async () => {
    const compose = await readFile(new URL('../../../compose.yaml', import.meta.url), 'utf8');
    const api = compose.match(/\n  api:\n([\s\S]*?)\n  worker:\n/)?.[1] ?? '';
    const worker = compose.match(/\n  worker:\n([\s\S]*?)\n  redis:\n/)?.[1] ?? '';
    const redis = compose.match(/\n  redis:\n([\s\S]*?)\nvolumes:\n/)?.[1] ?? '';

    for (const service of [api, worker, redis]) {
      expect(service).toContain('restart: unless-stopped');
      expect(service).toContain('healthcheck:');
      expect(service).toContain('start_period:');
    }
    expect(redis).toContain("'--appendonly'");
    expect(redis).toContain("'--appendfsync'");
    expect(redis).toContain('redis-data:/data');
    expect(api).toContain("'--terminate-unresponsive'");
    expect(worker).toContain("'--terminate-unhealthy'");
    expect(redis).toContain('kill -TERM 1');
  });
});
