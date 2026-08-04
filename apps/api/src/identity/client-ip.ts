import { isIP } from 'node:net';

export function normalizeClientIp(value: string): string {
  const normalizedValue = value.toLowerCase();
  const ip = normalizedValue.startsWith('::ffff:')
    ? normalizedValue.slice('::ffff:'.length)
    : normalizedValue;
  if (isIP(ip) === 0) throw new Error(`Invalid client IP address: ${value}`);
  if (isIP(ip) === 4) return ip;
  return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
}
