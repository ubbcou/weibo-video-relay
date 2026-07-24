export interface DnsAddress {
  address: string;
  family: 4 | 6;
}

export interface RedirectRequest {
  approvedAddresses: readonly DnsAddress[];
  signal: AbortSignal;
  url: URL;
}

export interface RedirectResponse {
  location?: string;
  statusCode: number;
}

export interface DownloadRequest {
  maxBytes: number;
  onProgress: (downloadedBytes: number) => void;
  outputPath: string;
  signal: AbortSignal;
  sourceUrl: URL;
}

export interface MergeRequest {
  audioPath: string;
  outputPath: string;
  signal: AbortSignal;
  videoPath: string;
}

export interface ProcessResult {
  exitCode: number;
}

export interface ExternalServices {
  now: () => number;
  requestRedirect: (request: RedirectRequest) => Promise<RedirectResponse>;
  resolveDns: (hostname: string) => Promise<readonly DnsAddress[]>;
  runDownload: (request: DownloadRequest) => Promise<ProcessResult>;
  runMerge: (request: MergeRequest) => Promise<ProcessResult>;
}

async function unavailable(): Promise<never> {
  throw new Error('External operation is not configured');
}

export function createFailClosedExternalServices(): ExternalServices {
  return {
    now: Date.now,
    requestRedirect: unavailable,
    resolveDns: unavailable,
    runDownload: unavailable,
    runMerge: unavailable,
  };
}

declare module 'fastify' {
  interface FastifyInstance {
    externalServices: ExternalServices;
  }
}
