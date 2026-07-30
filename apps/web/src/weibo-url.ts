import { SUPPORTED_WEIBO_HOSTS } from '@ifnet/contracts';

export const INVALID_WEIBO_URL_MESSAGE =
  '这不是可识别的微博视频链接，请粘贴 weibo.com 或 t.cn 地址。';

const supportedWeiboHosts = new Set<string>(SUPPORTED_WEIBO_HOSTS);

export function isSupportedWeiboUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }

  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    supportedWeiboHosts.has(url.hostname.toLowerCase())
  );
}
