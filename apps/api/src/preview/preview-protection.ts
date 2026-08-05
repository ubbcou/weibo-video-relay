import { createHash } from 'node:crypto';

import type { PreviewQuota } from '@ifnet/contracts';
import type { Redis } from 'ioredis';

import type { CachedPreview } from './create-preview.js';
import {
  PREVIEW_RESOLUTION_LEASE_MS,
  PREVIEW_RESOLUTION_LOCK_TTL_MS,
} from './preview-constants.js';

const DAILY_LIMIT = 20;
const MINUTE_LIMIT = 10;
const MINUTE_MS = 60_000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_CLEANUP_TTL_MS = 10 * 60 * 1000;
const COUNTER_CLEANUP_SECONDS = 2 * 24 * 60 * 60;

export interface PreviewRateLimits {
  dailyLimit: number;
  minuteLimit: number;
}

export interface PreviewProtectionOptions {
  resolveRateLimits?: (usageSubject: string) => PreviewRateLimits | undefined;
}

const CONSUME_QUOTA_SCRIPT = `
local minute = tonumber(redis.call('GET', KEYS[1]) or '0')
local daily = tonumber(redis.call('GET', KEYS[2]) or '0')
if minute >= tonumber(ARGV[1]) then return {0, 1, minute, daily} end
if daily >= tonumber(ARGV[2]) then return {0, 2, minute, daily} end
minute = redis.call('INCR', KEYS[1])
daily = redis.call('INCR', KEYS[2])
if minute == 1 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
if daily == 1 then redis.call('EXPIRE', KEYS[2], ARGV[3]) end
return {1, 0, minute, daily}
`;

const ACQUIRE_RESOLUTION_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('EXISTS', KEYS[2]) == 1 then return 2 end
if redis.call('ZCARD', KEYS[1]) >= 2 then return 0 end
if not redis.call('SET', KEYS[2], ARGV[3], 'PX', ARGV[4], 'NX') then return 2 end
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])
return 1
`;

const RELEASE_RESOLUTION_SCRIPT = `
if redis.call('GET', KEYS[2]) == ARGV[1] then redis.call('DEL', KEYS[2]) end
redis.call('ZREM', KEYS[1], ARGV[1])
return 1
`;

export interface QuotaDecision {
  allowed: boolean;
  limit?: 'daily' | 'minute';
  quota: PreviewQuota;
  retryAfterSeconds?: number;
}

export interface PreviewProtectionStore {
  consumeQuota(
    usageSubject: string,
    now: number,
    rateLimits?: PreviewRateLimits,
  ): Promise<QuotaDecision>;
  getCachedPreview(cacheKey: string, now: number): Promise<CachedPreview | undefined>;
  releaseResolution(cacheKey: string, leaseId: string): Promise<void>;
  setCachedPreview(cacheKey: string, preview: CachedPreview, expiresAt: number): Promise<void>;
  tryAcquireResolution(
    cacheKey: string,
    leaseId: string,
    now: number,
  ): Promise<'acquired' | 'busy' | 'waiting'>;
}

interface Counter {
  count: number;
  window: number;
}

interface QuotaWindow {
  day: number;
  minute: number;
  resetsAt: string;
  resetsAtMs: number;
}

export function createMemoryPreviewProtectionStore(
  options: PreviewProtectionOptions = {},
): PreviewProtectionStore {
  const cachedPreviews = new Map<string, { expiresAt: number; preview: CachedPreview }>();
  const dailyCounters = new Map<string, Counter>();
  const minuteCounters = new Map<string, Counter>();
  const activeResolutions = new Map<string, { cacheKey: string; expiresAt: number }>();

  return {
    async consumeQuota(usageSubject, now, configuredRateLimits) {
      const window = quotaWindowAt(now);
      const rateLimits = configuredRateLimits ?? resolveRateLimits(options, usageSubject);
      const minute = currentCounter(minuteCounters, usageSubject, window.minute);
      const daily = currentCounter(dailyCounters, usageSubject, window.day);

      if (minute.count >= rateLimits.minuteLimit) {
        return rejectedQuotaDecision('minute', minute.count, daily.count, window, now, rateLimits);
      }
      if (daily.count >= rateLimits.dailyLimit) {
        return rejectedQuotaDecision('daily', minute.count, daily.count, window, now, rateLimits);
      }

      minute.count += 1;
      daily.count += 1;
      return {
        allowed: true,
        quota: createQuota(minute.count, daily.count, window.resetsAt, rateLimits),
      };
    },
    async getCachedPreview(cacheKey, now) {
      const cached = cachedPreviews.get(cacheKey);
      if (!cached) return undefined;
      if (cached.expiresAt > now) return cached.preview;

      cachedPreviews.delete(cacheKey);
      return undefined;
    },
    async releaseResolution(cacheKey, leaseId) {
      const active = activeResolutions.get(leaseId);
      if (active?.cacheKey === cacheKey) activeResolutions.delete(leaseId);
    },
    async setCachedPreview(cacheKey, preview, expiresAt) {
      cachedPreviews.set(cacheKey, { expiresAt, preview });
    },
    async tryAcquireResolution(cacheKey, leaseId, now) {
      for (const [activeLeaseId, active] of activeResolutions) {
        if (active.expiresAt <= now) activeResolutions.delete(activeLeaseId);
      }
      if ([...activeResolutions.values()].some((active) => active.cacheKey === cacheKey)) {
        return 'waiting';
      }
      if (activeResolutions.size >= 2) return 'busy';

      activeResolutions.set(leaseId, {
        cacheKey,
        expiresAt: now + PREVIEW_RESOLUTION_LEASE_MS,
      });
      return 'acquired';
    },
  };
}

export function createRedisPreviewProtectionStore(
  redis: Redis,
  prefix = 'preview-protection',
  options: PreviewProtectionOptions = {},
): PreviewProtectionStore {
  const activeKey = `${prefix}:active`;
  const hashed = (value: string) => createHash('sha256').update(value).digest('hex');
  const cacheKeyFor = (cacheKey: string) => `${prefix}:cache:${hashed(cacheKey)}`;
  const lockKeyFor = (cacheKey: string) => `${prefix}:lock:${hashed(cacheKey)}`;

  return {
    async consumeQuota(usageSubject, now, configuredRateLimits) {
      const window = quotaWindowAt(now);
      const subjectKey = hashed(usageSubject);
      const rateLimits = configuredRateLimits ?? resolveRateLimits(options, usageSubject);
      const raw = await redis.eval(
        CONSUME_QUOTA_SCRIPT,
        2,
        `${prefix}:quota:minute:${subjectKey}:${window.minute}`,
        `${prefix}:quota:daily:${subjectKey}:${window.day}`,
        rateLimits.minuteLimit,
        rateLimits.dailyLimit,
        COUNTER_CLEANUP_SECONDS,
      );
      const [allowed, limit, minuteCount, dailyCount] = (raw as Array<number | string>).map(Number);
      const currentMinuteCount = minuteCount ?? 0;
      const currentDailyCount = dailyCount ?? 0;
      const quota = createQuota(currentMinuteCount, currentDailyCount, window.resetsAt, rateLimits);

      if (allowed === 1) return { allowed: true, quota };
      return rejectedQuotaDecision(
        limit === 1 ? 'minute' : 'daily',
        currentMinuteCount,
        currentDailyCount,
        window,
        now,
        rateLimits,
      );
    },
    async getCachedPreview(cacheKey, now) {
      const redisKey = cacheKeyFor(cacheKey);
      const value = await redis.get(redisKey);
      if (!value) return undefined;

      try {
        const cached = JSON.parse(value) as { expiresAt: number; preview: CachedPreview };
        if (cached.expiresAt > now) return cached.preview;
      } catch {
        // Invalid cache entries are treated as misses and removed below.
      }
      await redis.del(redisKey);
      return undefined;
    },
    async releaseResolution(cacheKey, leaseId) {
      await redis.eval(RELEASE_RESOLUTION_SCRIPT, 2, activeKey, lockKeyFor(cacheKey), leaseId);
    },
    async setCachedPreview(cacheKey, preview, expiresAt) {
      await redis.set(
        cacheKeyFor(cacheKey),
        JSON.stringify({ expiresAt, preview }),
        'PX',
        CACHE_CLEANUP_TTL_MS,
      );
    },
    async tryAcquireResolution(cacheKey, leaseId, now) {
      const result = Number(
        await redis.eval(
          ACQUIRE_RESOLUTION_SCRIPT,
          2,
          activeKey,
          lockKeyFor(cacheKey),
          now,
          now + PREVIEW_RESOLUTION_LEASE_MS,
          leaseId,
          PREVIEW_RESOLUTION_LOCK_TTL_MS,
        ),
      );
      if (result === 1) return 'acquired';
      return result === 2 ? 'waiting' : 'busy';
    },
  };
}

function currentCounter(counters: Map<string, Counter>, key: string, window: number): Counter {
  const current = counters.get(key);
  if (current?.window === window) return current;

  const counter = { count: 0, window };
  counters.set(key, counter);
  return counter;
}

function quotaWindowAt(now: number): QuotaWindow {
  const day = Math.floor((now + SHANGHAI_OFFSET_MS) / DAY_MS);
  const resetsAtMs = (day + 1) * DAY_MS - SHANGHAI_OFFSET_MS;
  return {
    day,
    minute: Math.floor(now / MINUTE_MS),
    resetsAt: new Date(resetsAtMs).toISOString(),
    resetsAtMs,
  };
}

function rejectedQuotaDecision(
  limit: 'daily' | 'minute',
  minuteCount: number,
  dailyCount: number,
  window: QuotaWindow,
  now: number,
  rateLimits: PreviewRateLimits,
): QuotaDecision {
  const retryAt = limit === 'minute' ? (window.minute + 1) * MINUTE_MS : window.resetsAtMs;
  return {
    allowed: false,
    limit,
    quota: createQuota(minuteCount, dailyCount, window.resetsAt, rateLimits),
    retryAfterSeconds: Math.ceil((retryAt - now) / 1000),
  };
}

function createQuota(
  minuteCount: number,
  dailyCount: number,
  resetsAt: string,
  rateLimits: PreviewRateLimits,
): PreviewQuota {
  return {
    dailyRemaining: Math.max(0, rateLimits.dailyLimit - dailyCount),
    minuteRemaining: Math.max(0, rateLimits.minuteLimit - minuteCount),
    resetsAt,
  };
}

function resolveRateLimits(
  options: PreviewProtectionOptions,
  usageSubject: string,
): PreviewRateLimits {
  return (
    options.resolveRateLimits?.(usageSubject) ?? {
      dailyLimit: DAILY_LIMIT,
      minuteLimit: MINUTE_LIMIT,
    }
  );
}
