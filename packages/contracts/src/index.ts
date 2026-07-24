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
