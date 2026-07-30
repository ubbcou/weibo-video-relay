import { Resolver } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';

import type {
  DnsAddress,
  ExternalServices,
  PinnedHttpRequest,
  PinnedHttpResponse,
} from './external-services.js';
import { unavailableExternalOperation } from './external-services.js';
import { createWeiboInspector } from './weibo-inspector.js';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function createProductionExternalServices(): ExternalServices {
  const resolveDns = async (
    hostname: string,
    signal: AbortSignal,
  ): Promise<readonly DnsAddress[]> => {
    const resolver = new Resolver();
    let rejectAborted: (reason: unknown) => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAborted = reject;
    });
    const cancel = () => {
      resolver.cancel();
      rejectAborted(signal.reason ?? new Error('DNS lookup aborted'));
    };
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });

    try {
      const [ipv4, ipv6] = await Promise.race([
        Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]),
        aborted,
      ]);
      signal.throwIfAborted();
      const addresses: DnsAddress[] = [];
      if (ipv4.status === 'fulfilled') {
        addresses.push(...ipv4.value.map((address) => ({ address, family: 4 as const })));
      }
      if (ipv6.status === 'fulfilled') {
        addresses.push(...ipv6.value.map((address) => ({ address, family: 6 as const })));
      }
      if (addresses.length === 0) {
        throw ipv4.status === 'rejected'
          ? ipv4.reason
          : ipv6.status === 'rejected'
            ? ipv6.reason
            : new Error('DNS lookup returned no addresses');
      }
      return addresses;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  };
  const requestPinnedHttp = (request: PinnedHttpRequest) => sendPinnedHttpRequest(request);

  return {
    inspectVideo: createWeiboInspector({ requestPinnedHttp, resolveDns }),
    now: Date.now,
    requestPinnedHttp,
    resolveDns,
    runDownload: unavailableExternalOperation,
    runMerge: unavailableExternalOperation,
  };
}

async function sendPinnedHttpRequest(request: PinnedHttpRequest): Promise<PinnedHttpResponse> {
  const approved = request.approvedAddresses[0];
  if (!approved) throw new Error('No approved destination address');

  return new Promise((resolve, reject) => {
    const transport = request.url.protocol === 'https:' ? https : http;
    const outgoing = transport.request(
      request.url,
      {
        headers: {
          'user-agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36',
          ...request.headers,
        },
        lookup: (_hostname, options, callback) => {
          if (options.all) {
            callback(
              null,
              request.approvedAddresses.map(({ address, family }) => ({ address, family })),
            );
            return;
          }
          callback(null, approved.address, approved.family);
        },
        method: request.method ?? 'HEAD',
        signal: request.signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;

        response.on('data', (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_RESPONSE_BYTES) {
            outgoing.destroy(new Error('Upstream response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.once('end', () => {
          const bodyBytes = Buffer.concat(chunks);
          const contentType = Array.isArray(response.headers['content-type'])
            ? response.headers['content-type'][0]
            : response.headers['content-type'];
          resolve({
            body: request.responseType === 'bytes' ? undefined : bodyBytes.toString('utf8'),
            bodyBytes: request.responseType === 'bytes' ? bodyBytes : undefined,
            contentType,
            location: response.headers.location,
            statusCode: response.statusCode ?? 502,
          });
        });
      },
    );
    outgoing.once('error', reject);
    if (request.body) outgoing.write(request.body);
    outgoing.end();
  });
}
