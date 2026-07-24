import { lookup } from 'node:dns/promises';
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
  const resolveDns = async (hostname: string): Promise<readonly DnsAddress[]> => {
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.flatMap(({ address, family }): DnsAddress[] =>
      family === 4 || family === 6 ? [{ address, family }] : [],
    );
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
          resolve({
            body: Buffer.concat(chunks).toString('utf8'),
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
