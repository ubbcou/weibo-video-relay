import { Resolver } from 'node:dns/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createProductionExternalServices } from '../src/runtime/production-external-services.js';

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe('production external services', () => {
  it('cancels pending DNS queries when the request is aborted', async () => {
    const pendingDns = new Promise<string[]>(() => undefined);
    vi.spyOn(Resolver.prototype, 'resolve4').mockReturnValue(pendingDns);
    vi.spyOn(Resolver.prototype, 'resolve6').mockReturnValue(pendingDns);
    const cancel = vi.spyOn(Resolver.prototype, 'cancel');
    const externalServices = createProductionExternalServices();
    const abortController = new AbortController();
    const reason = new Error('preview timed out');

    const pending = externalServices.resolveDns('weibo.com', abortController.signal);
    abortController.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('connects through the pinned address when Node requests all lookup results', async () => {
    const server = createServer((_request, response) => response.end('ok'));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const externalServices = createProductionExternalServices();

    const response = await externalServices.requestPinnedHttp({
      approvedAddresses: [{ address: '127.0.0.1', family: 4 }],
      method: 'GET',
      signal: AbortSignal.timeout(1_000),
      url: new URL(`http://pinned.example:${port}/video`),
    });

    expect(response).toMatchObject({ body: 'ok', statusCode: 200 });
  });

  it('preserves binary response bytes and content type for proxied thumbnails', async () => {
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'image/jpeg');
      response.end(image);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const externalServices = createProductionExternalServices();

    const response = await externalServices.requestPinnedHttp({
      approvedAddresses: [{ address: '127.0.0.1', family: 4 }],
      method: 'GET',
      responseType: 'bytes',
      signal: AbortSignal.timeout(1_000),
      url: new URL(`http://pinned.example:${port}/cover.jpg`),
    });

    expect(response).toMatchObject({
      bodyBytes: image,
      contentType: 'image/jpeg',
      statusCode: 200,
    });
    expect(response.body).toBeUndefined();
  });
});
