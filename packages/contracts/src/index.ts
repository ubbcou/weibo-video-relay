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
