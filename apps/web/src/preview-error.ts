import type { ApiErrorResponse } from '@ifnet/contracts';

type PreviewApiError = ApiErrorResponse['error'];

export function formatPreviewErrorMessage(error: PreviewApiError): string {
  if (error.code !== 'PREVIEW_MINUTE_LIMIT' || error.retryAfterSeconds === undefined) {
    return error.message;
  }

  return `${error.message}约 ${error.retryAfterSeconds} 秒后可重试。`;
}
