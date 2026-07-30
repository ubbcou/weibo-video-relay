import type { ApiErrorResponse } from '@ifnet/contracts';

import { INVALID_WEIBO_URL_MESSAGE } from './weibo-url.js';

type PreviewApiError = ApiErrorResponse['error'];

export function formatPreviewErrorMessage(error: PreviewApiError): string {
  if (error.code === 'INVALID_URL') {
    return INVALID_WEIBO_URL_MESSAGE;
  }
  if (error.code !== 'PREVIEW_MINUTE_LIMIT' || error.retryAfterSeconds === undefined) {
    return error.message;
  }

  return `${error.message}约 ${error.retryAfterSeconds} 秒后可重试。`;
}
