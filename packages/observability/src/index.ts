import { createHmac } from 'node:crypto';

export type LogLevel = 'error' | 'info' | 'warn';
export type LogFields = Readonly<Record<string, unknown>>;

export interface StructuredLogger {
  error: (event: string, fields?: LogFields) => void;
  info: (event: string, fields?: LogFields) => void;
  warn: (event: string, fields?: LogFields) => void;
}

export interface StructuredLoggerOptions {
  now?: () => number;
  service: 'api' | 'worker';
  write?: (line: string, level: LogLevel) => void;
}

const MAX_LOG_STRING_LENGTH = 256;
const SENSITIVE_KEY =
  /(authorization|cookie|directory|ip$|output|password|path$|secret|stderr|stdout|token)/i;
const URL_KEY = /url$/i;
const URL_WITH_QUERY = /https?:\/\/[^\s"']+/gi;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~-]+/gi;
const INTERNAL_PATH = /(^|[\s=:])\/(?:app|data|private|tmp|Users|var)\/[^\s,"']+/g;

export const noopLogger: StructuredLogger = {
  error: () => undefined,
  info: () => undefined,
  warn: () => undefined,
};

export function createStructuredLogger(options: StructuredLoggerOptions): StructuredLogger {
  const now = options.now ?? Date.now;
  const write =
    options.write ??
    ((line: string, level: LogLevel) => {
      (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`);
    });

  const log = (level: LogLevel, event: string, fields: LogFields = {}): void => {
    write(
      JSON.stringify({
        timestamp: new Date(now()).toISOString(),
        level,
        service: options.service,
        event: sanitizeText(event),
        ...sanitizeFields(fields),
      }),
      level,
    );
  };

  return {
    error: (event, fields) => log('error', event, fields),
    info: (event, fields) => log('info', event, fields),
    warn: (event, fields) => log('warn', event, fields),
  };
}

export function fingerprintIp(ip: string, secret: string): string {
  return createHmac('sha256', secret).update(ip).digest('hex').slice(0, 16);
}

export function sanitizeUrl(value: string): string {
  try {
    const url = new URL(value, 'http://local.invalid');
    const relative = !/^[a-z][a-z\d+.-]*:/i.test(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return relative ? url.pathname : url.toString();
  } catch {
    return '[redacted-url]';
  }
}

function sanitizeFields(fields: LogFields): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, sanitizeValue(key, value)]),
  );
}

function sanitizeValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEY.test(key)) return '[redacted]';
  if (URL_KEY.test(key) && typeof value === 'string') return sanitizeUrl(value);
  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeValue('item', item));
  if (typeof value === 'object' && value !== null) {
    return sanitizeFields(value as Record<string, unknown>);
  }
  return String(value);
}

function sanitizeText(value: string): string {
  return value
    .replace(BEARER, 'Bearer [redacted]')
    .replace(URL_WITH_QUERY, (url) => sanitizeUrl(url))
    .replace(IPV4, '[redacted-ip]')
    .replace(INTERNAL_PATH, '$1[redacted-path]')
    .slice(0, MAX_LOG_STRING_LENGTH);
}
