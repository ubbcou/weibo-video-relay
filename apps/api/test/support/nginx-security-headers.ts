import { expect } from 'vitest';

type HeaderSource = Headers | Readonly<Record<string, number | string | string[] | undefined>>;

export function expectNginxSecurityHeaders(headers: HeaderSource): void {
  expect(readHeader(headers, 'content-security-policy')).toBe(
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.sinaimg.cn; media-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  expect(readHeader(headers, 'permissions-policy')).toBe(
    'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  );
  expect(readHeader(headers, 'x-content-type-options')).toBe('nosniff');
  expect(readHeader(headers, 'referrer-policy')).toBe('no-referrer');
  expect(readHeader(headers, 'server')).toBe('nginx');
}

function readHeader(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? undefined;
  }
  const value = (headers as Readonly<Record<string, number | string | string[] | undefined>>)[name];
  return Array.isArray(value) ? value.join(', ') : value?.toString();
}
