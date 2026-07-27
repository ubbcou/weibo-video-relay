export interface HealthCheckResult {
  status: 'ok' | 'unavailable';
  message?: string;
}

export interface LiveHealthResponse {
  status: 'ok';
  service: 'api';
}

export interface ReadyHealthResponse {
  status: 'ready' | 'not_ready';
  checks: {
    redis: HealthCheckResult;
    storage: HealthCheckResult;
    worker: HealthCheckResult;
  };
}

export type PreviewErrorCode =
  | 'INVALID_URL'
  | 'UNSUPPORTED_PLATFORM'
  | 'UNSAFE_ADDRESS'
  | 'TOO_MANY_REDIRECTS'
  | 'LOGIN_REQUIRED'
  | 'PRIVATE_VIDEO'
  | 'NO_SUPPORTED_FORMAT'
  | 'VIDEO_TOO_LARGE'
  | 'UPSTREAM_FAILURE'
  | 'PREVIEW_MINUTE_LIMIT'
  | 'PREVIEW_DAILY_LIMIT'
  | 'PREVIEW_CAPACITY'
  | 'PREVIEW_TIMEOUT';

export interface PreviewQuota {
  dailyRemaining: number;
  minuteRemaining: number;
  resetsAt: string;
}

export interface PreviewSuccessResponse {
  canCreateTask: true;
  durationSeconds: number;
  estimatedBytes: number | null;
  previewToken: string;
  previewTokenExpiresAt: string;
  quota: PreviewQuota;
  resolution: string;
  selectedFormat: string;
  sizeKnown: boolean;
  thumbnailUrl: string;
  title: string;
  videoId: string;
}

export interface ApiErrorResponse {
  error: {
    code: PreviewErrorCode;
    message: string;
    retryAfterSeconds?: number;
  };
  quota?: PreviewQuota;
}

export type DownloadTaskStatus = 'queued' | 'downloading' | 'merging' | 'completed' | 'failed';

export interface CreateDownloadTaskResponse {
  status: 'queued';
  taskId: string;
  taskToken: string;
}

export type DownloadErrorCode =
  | 'INVALID_PREVIEW_TOKEN'
  | 'PREVIEW_TOKEN_EXPIRED'
  | 'DOWNLOAD_QUEUE_UNAVAILABLE'
  | 'TASK_UNAUTHORIZED'
  | 'DOWNLOAD_FAILED';

export interface DownloadApiErrorResponse {
  error: {
    code: DownloadErrorCode;
    message: string;
  };
}

export type DownloadTaskResponse =
  | {
      status: 'queued';
      taskId: string;
    }
  | {
      downloadedBytes: number;
      status: 'downloading' | 'merging';
      taskId: string;
    }
  | {
      downloadUrl: string;
      expiresAt: string;
      fileSize: number;
      status: 'completed';
      taskId: string;
    }
  | {
      error: { code: 'DOWNLOAD_FAILED'; message: string };
      status: 'failed';
      taskId: string;
    };

export const DOWNLOAD_QUEUE_NAME = 'video-downloads';

export interface DownloadJobData {
  clientIp: string;
  createdAt: number;
  preview: {
    estimatedBytes: number | null;
    formatId: string;
    mediaUrl: string;
    resolution: string;
    sourceUrl: string;
    title: string;
    videoId: string;
  };
  taskId: string;
  tokenHash: string;
}

export interface DownloadJobProgress {
  downloadedBytes: number;
  status: 'downloading' | 'merging';
}

export interface DownloadJobResult {
  completedAt: number;
  expiresAt: number;
  fileName: string;
  fileSize: number;
}
