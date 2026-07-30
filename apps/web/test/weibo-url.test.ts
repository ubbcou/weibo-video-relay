import { describe, expect, it } from 'vitest';

import { isSupportedWeiboUrl } from '../src/weibo-url.js';

describe('supported Weibo URL', () => {
  it.each([
    'https://weibo.com/tv/show/1034:test',
    'https://www.weibo.com/123/video/456',
    'https://video.weibo.com/show?fid=1034:test',
    'https://m.weibo.cn/status/123',
    'http://weibo.cn/123',
    'https://t.cn/A6example',
  ])('accepts %s', (url) => {
    expect(isSupportedWeiboUrl(url)).toBe(true);
  });

  it.each([
    '出去玩',
    'https://example.com/video',
    'https://weibo.com.evil.example/video',
    'https://user:pass@weibo.com/video',
    'https://weibo.com:8443/video',
    'ftp://weibo.com/video',
  ])('rejects %s', (url) => {
    expect(isSupportedWeiboUrl(url)).toBe(false);
  });
});
