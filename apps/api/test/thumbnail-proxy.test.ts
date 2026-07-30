import { describe, expect, it, vi } from 'vitest';

import {
  createThumbnailProxy,
  createThumbnailProxyAccess,
} from '../src/preview/thumbnail-proxy.js';
import { createFailClosedExternalServices } from '../src/runtime/external-services.js';

describe('thumbnail proxy capacity', () => {
  it('rejects queued work before the production proxy timeout', async () => {
    const now = Date.UTC(2026, 6, 30, 8);
    const secret = 'test-thumbnail-secret';
    const releases: Array<() => void> = [];
    const requestedHosts: string[] = [];
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const externalServices = {
      ...createFailClosedExternalServices(),
      now: () => now,
      requestPinnedHttp: vi.fn(async (request) => {
        requestedHosts.push(request.url.hostname);
        if (request.url.hostname !== 'third.sinaimg.cn') {
          await new Promise<void>((resolve) => releases.push(resolve));
        }
        return { bodyBytes: image, contentType: 'image/jpeg', statusCode: 200 };
      }),
      resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
    };
    const proxy = createThumbnailProxy(externalServices, secret, { capacityWaitMs: 20 });
    const fetch = (host: string, clientKey: string) => {
      const access = createThumbnailProxyAccess(
        `https://${host}.sinaimg.cn/cover.jpg`,
        now + 60_000,
        secret,
      );
      const routeId = access.url.split('/').at(-1);
      if (!routeId) throw new Error('Expected thumbnail route id');
      return proxy.fetch(routeId, access.token, now, clientKey);
    };

    const first = fetch('first', 'client-1');
    const second = fetch('second', 'client-2');
    await vi.waitFor(() => expect(requestedHosts).toHaveLength(2));
    const third = fetch('third', 'client-3');

    try {
      const result = await Promise.race([
        third.then(
          () => 'resolved',
          (error: unknown) => error,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve('still-pending'), 100)),
      ]);

      expect(result).toMatchObject({ failure: 'capacity' });
      expect(requestedHosts).not.toContain('third.sinaimg.cn');
    } finally {
      releases.splice(0).forEach((release) => release());
      await Promise.allSettled([first, second, third]);
    }
  });
});
