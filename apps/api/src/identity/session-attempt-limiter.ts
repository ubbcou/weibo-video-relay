import { createHash } from 'node:crypto';

import type { Redis } from 'ioredis';

import { normalizeClientIp } from './client-ip.js';

const DEFAULT_GLOBAL_LIMIT = 100;
const DEFAULT_PER_IP_LIMIT = 5;
const DEFAULT_WINDOW_MS = 60_000;

const CONSUME_ATTEMPT_SCRIPT = `
local sourceCount = tonumber(redis.call('GET', KEYS[1]) or '0')
local globalCount = tonumber(redis.call('GET', KEYS[2]) or '0')
if sourceCount >= tonumber(ARGV[1]) then return {0, 1} end
if globalCount >= tonumber(ARGV[2]) then return {0, 2} end
sourceCount = redis.call('INCR', KEYS[1])
globalCount = redis.call('INCR', KEYS[2])
if sourceCount == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[3]) end
if globalCount == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[3]) end
return {1, 0}
`;

export interface SessionAttemptDecision {
  allowed: boolean;
  limit?: 'global' | 'source';
  retryAfterSeconds?: number;
}

export interface SessionAttemptLimiter {
  consume(clientIp: string, now: number): Promise<SessionAttemptDecision>;
}

export interface SessionAttemptLimiterOptions {
  globalLimit?: number;
  perIpLimit?: number;
  windowMs?: number;
}

interface Counter {
  count: number;
  window: number;
}

export function createMemorySessionAttemptLimiter(
  options: SessionAttemptLimiterOptions = {},
): SessionAttemptLimiter {
  const limits = resolveOptions(options);
  const sourceCounters = new Map<string, Counter>();
  let globalCounter: Counter | undefined;

  return {
    async consume(clientIp, now) {
      const source = normalizeClientIp(clientIp);
      const window = currentWindow(now, limits.windowMs);
      const sourceCounter = currentCounter(sourceCounters, source, window);
      if (globalCounter?.window !== window) globalCounter = { count: 0, window };

      if (sourceCounter.count >= limits.perIpLimit) {
        return rejected('source', now, window, limits.windowMs);
      }
      if (globalCounter.count >= limits.globalLimit) {
        return rejected('global', now, window, limits.windowMs);
      }
      sourceCounter.count += 1;
      globalCounter.count += 1;
      return { allowed: true };
    },
  };
}

export function createRedisSessionAttemptLimiter(
  redis: Redis,
  prefix = 'identity:v1:session-attempts',
  options: SessionAttemptLimiterOptions = {},
): SessionAttemptLimiter {
  const limits = resolveOptions(options);

  return {
    async consume(clientIp, now) {
      const source = normalizeClientIp(clientIp);
      const window = currentWindow(now, limits.windowMs);
      const sourceHash = createHash('sha256').update(source).digest('hex');
      const result = await redis.eval(
        CONSUME_ATTEMPT_SCRIPT,
        2,
        `${prefix}:source:${sourceHash}:${window}`,
        `${prefix}:global:${window}`,
        limits.perIpLimit,
        limits.globalLimit,
        limits.windowMs * 2,
      );
      const [allowed, limit] = (result as Array<number | string>).map(Number);
      if (allowed === 1) return { allowed: true };
      return rejected(limit === 1 ? 'source' : 'global', now, window, limits.windowMs);
    },
  };
}

function resolveOptions(options: SessionAttemptLimiterOptions) {
  return {
    globalLimit: positiveInteger(options.globalLimit ?? DEFAULT_GLOBAL_LIMIT, 'globalLimit'),
    perIpLimit: positiveInteger(options.perIpLimit ?? DEFAULT_PER_IP_LIMIT, 'perIpLimit'),
    windowMs: positiveInteger(options.windowMs ?? DEFAULT_WINDOW_MS, 'windowMs'),
  };
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function currentWindow(now: number, windowMs: number): number {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('now must be a positive timestamp');
  return Math.floor(now / windowMs);
}

function currentCounter(counters: Map<string, Counter>, key: string, window: number): Counter {
  const existing = counters.get(key);
  if (existing?.window === window) return existing;
  const counter = { count: 0, window };
  counters.set(key, counter);
  return counter;
}

function rejected(
  limit: 'global' | 'source',
  now: number,
  window: number,
  windowMs: number,
): SessionAttemptDecision {
  return {
    allowed: false,
    limit,
    retryAfterSeconds: Math.max(1, Math.ceil(((window + 1) * windowMs - now) / 1_000)),
  };
}
