export interface DnsAddress {
  address: string;
  family: 4 | 6;
}

export interface PinnedHttpRequest {
  approvedAddresses: readonly DnsAddress[];
  body?: string;
  headers?: Readonly<Record<string, string>>;
  method?: 'GET' | 'HEAD' | 'POST';
  responseType?: 'bytes' | 'text';
  signal: AbortSignal;
  url: URL;
}

export interface PinnedHttpResponse {
  body?: string;
  bodyBytes?: Buffer;
  contentType?: string;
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

export interface VideoFormat {
  container: string;
  estimatedBytes: number | null;
  formatId: string;
  height: number;
  mediaUrl: string;
  width: number;
}

export interface VideoInspection {
  durationSeconds: number;
  formats: readonly VideoFormat[];
  thumbnailUrl: string;
  title: string;
  videoId: string;
}

export interface VideoInspectionRequest {
  approvedAddresses: readonly DnsAddress[];
  signal: AbortSignal;
  url: URL;
}

export type VideoInspectionFailure =
  'login_required' | 'private_video' | 'unsafe_address' | 'upstream_failure';

export class VideoInspectionError extends Error {
  constructor(readonly failure: VideoInspectionFailure) {
    super(failure);
    this.name = 'VideoInspectionError';
  }
}

export interface ExternalServices {
  inspectVideo: (request: VideoInspectionRequest) => Promise<VideoInspection>;
  now: () => number;
  requestPinnedHttp: (request: PinnedHttpRequest) => Promise<PinnedHttpResponse>;
  resolveDns: (hostname: string, signal: AbortSignal) => Promise<readonly DnsAddress[]>;
  runDownload: (request: DownloadRequest) => Promise<ProcessResult>;
  runMerge: (request: MergeRequest) => Promise<ProcessResult>;
}

export async function unavailableExternalOperation(): Promise<never> {
  throw new Error('External operation is not configured');
}

export function createFailClosedExternalServices(): ExternalServices {
  return {
    inspectVideo: unavailableExternalOperation,
    now: Date.now,
    requestPinnedHttp: unavailableExternalOperation,
    resolveDns: unavailableExternalOperation,
    runDownload: unavailableExternalOperation,
    runMerge: unavailableExternalOperation,
  };
}

declare module 'fastify' {
  interface FastifyInstance {
    externalServices: ExternalServices;
  }
}
