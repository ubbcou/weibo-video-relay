import { describe, expect, it } from 'vitest';

import { formatPreviewErrorMessage } from '../src/preview-error.js';

describe('preview error message', () => {
  it('tells the visitor exactly which link formats can fix an invalid URL', () => {
    expect(
      formatPreviewErrorMessage({
        code: 'INVALID_URL',
        message: '请输入有效的微博视频链接。',
      }),
    ).toBe('这不是可识别的微博视频链接，请粘贴 weibo.com 或 t.cn 地址。');
  });

  it('tells the visitor when a minute-limited preview can be retried', () => {
    expect(
      formatPreviewErrorMessage({
        code: 'PREVIEW_MINUTE_LIMIT',
        message: '解析请求过于频繁，请稍后重试。',
        retryAfterSeconds: 37,
      }),
    ).toBe('解析请求过于频繁，请稍后重试。约 37 秒后可重试。');
  });
});
