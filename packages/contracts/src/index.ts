export interface HealthCheckResult {
  status: 'ok' | 'unavailable';
  message?: string;
}

export interface LiveHealthResponse {
  status: 'ok';
  service: 'api';
}

export type SessionIdentityResponse =
  | { kind: 'visitor' }
  | {
      displayName: string;
      kind: 'member';
      memberId: string;
      quotaProfileId: string;
    };

export type SessionErrorCode =
  'IDENTITY_UNAVAILABLE' | 'INVALID_CREDENTIAL' | 'INVALID_ORIGIN' | 'SESSION_ATTEMPT_LIMIT';

export interface SessionErrorResponse {
  error: {
    code: SessionErrorCode;
    message: string;
    retryAfterSeconds?: number;
  };
}

export interface ReadyHealthResponse {
  status: 'ready' | 'not_ready';
  checks: {
    disk: HealthCheckResult;
    downloads: HealthCheckResult;
    redis: HealthCheckResult;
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

export const SUPPORTED_WEIBO_HOSTS = [
  'm.weibo.cn',
  'video.weibo.com',
  'weibo.cn',
  'weibo.com',
  'www.weibo.com',
  't.cn',
] as const;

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

export interface CreateDownloadTaskResponse {
  quota: DownloadQuota;
  status: 'queued';
  taskId: string;
}

export interface DownloadQuota {
  availability: 'available' | 'disk_pressure' | 'storage_full';
  dailyRemaining: number;
  globalBytesRemaining: number;
  globalQueueRemaining: number;
  minuteRemaining: number;
  resetsAt: string;
  storageBytesRemaining: number;
}

export type DownloadTaskFailureCode =
  | 'DOWNLOAD_FILE_TOO_LARGE'
  | 'DOWNLOAD_PROCESS_UNAVAILABLE'
  | 'DOWNLOAD_SERVER_ERROR'
  | 'DOWNLOAD_TIMEOUT'
  | 'DOWNLOAD_UPSTREAM_FAILURE';

export type DownloadErrorCode =
  | 'INVALID_PREVIEW_TOKEN'
  | 'PREVIEW_TOKEN_EXPIRED'
  | 'DOWNLOAD_QUEUE_UNAVAILABLE'
  | 'TASK_UNAUTHORIZED'
  | 'TASK_NOT_CANCELLABLE'
  | 'TASK_CANCELLATION_PENDING'
  | 'TASK_MINUTE_LIMIT'
  | 'TASK_DAILY_LIMIT'
  | 'TASK_SUBJECT_QUEUE_LIMIT'
  | 'DOWNLOAD_QUEUE_FULL'
  | 'DOWNLOAD_GLOBAL_BYTES_LIMIT'
  | 'DOWNLOAD_DISK_PRESSURE'
  | 'DOWNLOAD_STORAGE_FULL'
  | DownloadTaskFailureCode
  | 'TASK_CANCELLED';

export interface DownloadApiErrorResponse {
  error: {
    code: DownloadErrorCode;
    message: string;
    retryAfterSeconds?: number;
  };
  quota?: DownloadQuota;
}

export type DownloadTaskResponse =
  | {
      attempt: number;
      canCancel: true;
      maxAttempts: number;
      queuePosition: number;
      status: 'queued';
      taskId: string;
    }
  | {
      attempt: number;
      canCancel: boolean;
      downloadedBytes: number;
      maxAttempts: number;
      progressPercent: number;
      status: 'downloading' | 'merging';
      taskId: string;
    }
  | {
      attempt: number;
      canCancel: false;
      downloadUrl: string;
      expiresAt: string;
      expiresInSeconds: number;
      fileSize: number;
      maxAttempts: number;
      status: 'completed';
      taskId: string;
    }
  | {
      attempt: number;
      canCancel: false;
      expiresAt: string;
      expiresInSeconds: 0;
      maxAttempts: number;
      status: 'expired';
      taskId: string;
    }
  | {
      attempt: number;
      canCancel: false;
      error: {
        code: DownloadTaskFailureCode;
        message: string;
      };
      maxAttempts: number;
      status: 'failed';
      taskId: string;
    }
  | {
      attempt: number;
      canCancel: false;
      error: { code: 'TASK_CANCELLED'; message: string };
      maxAttempts: number;
      status: 'cancelled';
      taskId: string;
    };

export const DOWNLOAD_QUEUE_NAME = 'video-downloads';
export const DOWNLOAD_CANCEL_KEY_PREFIX = 'download:cancelled:';
export const DOWNLOAD_CANCEL_ACK_KEY_PREFIX = 'download:cancelled:ack:';
export const DOWNLOAD_EXPIRED_KEY_PREFIX = 'download:expired:';
export const DOWNLOAD_OWNER_CANCEL_KEY_PREFIX = 'download:owner-cancelled:';
export const DOWNLOAD_PROCESS_KEY_PREFIX = 'download:process:';
export const DOWNLOAD_REUSED_TASK_KEY_PREFIX = 'download:reused-task:';
export const DOWNLOAD_MAX_ATTEMPTS = 3;
export const DOWNLOAD_MAX_FILE_BYTES = 500 * 1024 * 1024;

const DAY_MS = 24 * 60 * 60 * 1_000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;

export function millisecondsUntilNextShanghaiDay(now: number): number {
  const day = Math.floor((now + SHANGHAI_OFFSET_MS) / DAY_MS);
  const nextDay = (day + 1) * DAY_MS - SHANGHAI_OFFSET_MS;
  return Math.max(1, nextDay - now);
}

export interface DownloadJobData {
  authorizationVersion: 2;
  createdAt: number;
  ownerSubject: string;
  preview: {
    estimatedBytes: number | null;
    formatId: string;
    mediaUrl: string;
    resolution: string;
    sourceUrl: string;
    title: string;
    videoId: string;
  };
  runtimeDeadlineAt?: number;
  taskId: string;
  tokenHash: string;
  reusedArtifact?: {
    expiresAt: number;
    fileName: string;
    fileSize: number;
    storageTaskId: string;
  };
}

export interface DownloadJobProgress {
  downloadedBytes: number;
  progressPercent: number;
  status: 'downloading' | 'merging';
}

export interface DownloadJobResult {
  completedAt: number;
  expiresAt: number;
  fileName: string;
  fileSize: number;
  storageTaskId?: string;
}
