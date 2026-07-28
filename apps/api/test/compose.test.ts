import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

describe('Docker Compose degradation boundary', () => {
  it('starts the public edge without waiting for download-admission readiness', async () => {
    const compose = await readFile(new URL('../../../compose.yaml', import.meta.url), 'utf8');
    const edgeService = compose.match(/\n  edge:\n([\s\S]*?)\n  api:\n/)?.[1];

    expect(edgeService).toContain('condition: service_started');
    expect(edgeService).not.toContain('condition: service_healthy');
  });
});
