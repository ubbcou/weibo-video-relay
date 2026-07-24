import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { createProductionExternalServices } from '../src/runtime/production-external-services.js';

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe('production external services', () => {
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
});
