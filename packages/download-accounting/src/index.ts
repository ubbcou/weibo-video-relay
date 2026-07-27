import { createHash } from 'node:crypto';

import type { DownloadQuota } from '@ifnet/contracts';

export type { DownloadQuota } from '@ifnet/contracts';

export const DOWNLOAD_DAILY_LIMIT = 5;
export const DOWNLOAD_MINUTE_LIMIT = 5;
export const DOWNLOAD_GLOBAL_QUEUE_LIMIT = 50;
export const DOWNLOAD_GLOBAL_DAILY_BYTES_LIMIT = 10 * 1024 * 1024 * 1024;
export const DOWNLOAD_UNKNOWN_SIZE_RESERVATION = 500 * 1024 * 1024;
export const DOWNLOAD_QUEUE_RETRY_SECONDS = 2;

const MINUTE_MS = 60_000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const COUNTER_TTL_SECONDS = 3 * 24 * 60 * 60;
const TASK_TTL_SECONDS = 2 * 24 * 60 * 60;

export interface ReusableArtifact {
  expiresAt: number;
  fileName: string;
  fileSize: number;
  storageTaskId: string;
}

export type AdmissionFailure = 'daily' | 'global_bytes' | 'global_queue' | 'ip_queue' | 'minute';

export type AdmissionDecision =
  | { allowed: true; artifact?: ReusableArtifact; quota: DownloadQuota }
  | {
      allowed: false;
      limit: AdmissionFailure;
      quota: DownloadQuota;
      retryAfterSeconds: number;
    };

export interface DownloadAccountingStore {
  admit(input: {
    cacheKey: string;
    clientIp: string;
    estimatedBytes: number | null;
    now: number;
    taskId: string;
  }): Promise<AdmissionDecision>;
  getQuota(clientIp: string, now: number): Promise<DownloadQuota>;
  markActive(taskId: string): Promise<void>;
  markRetry(taskId: string, now: number): Promise<void>;
  rollbackAdmission(taskId: string): Promise<void>;
  settleCancelled(taskId: string): Promise<void>;
  settleCompleted(taskId: string, artifact: ReusableArtifact): Promise<void>;
  settleFailed(taskId: string): Promise<void>;
}

interface RedisLike {
  eval(script: string, numberOfKeys: number, ...args: Array<number | string>): Promise<unknown>;
}

const ADMIT_SCRIPT = `
local minute = tonumber(redis.call('GET', KEYS[1]) or '0')
local daily = tonumber(redis.call('GET', KEYS[2]) or '0')
local globalBytes = tonumber(redis.call('GET', KEYS[3]) or '0')
local ipQueued = redis.call('ZCARD', KEYS[5])
local globalQueued = redis.call('ZCARD', KEYS[4])
local artifactRaw = redis.call('GET', KEYS[7])
local artifact = nil
if artifactRaw then
  local ok, decoded = pcall(cjson.decode, artifactRaw)
  if ok and tonumber(decoded.expiresAt or 0) > tonumber(ARGV[7]) then
    artifact = decoded
  else
    redis.call('DEL', KEYS[7])
    artifactRaw = false
  end
end
local reservation = artifact and 0 or tonumber(ARGV[6])
local rejection = 0
if minute >= tonumber(ARGV[1]) then rejection = 1
elseif daily >= tonumber(ARGV[2]) then rejection = 2
elseif ipQueued >= tonumber(ARGV[3]) then rejection = 3
elseif globalQueued >= tonumber(ARGV[4]) then rejection = 4
elseif globalBytes + reservation > tonumber(ARGV[5]) then rejection = 5
end
if rejection ~= 0 then
  return {0, rejection, minute, daily, globalQueued, globalBytes, artifactRaw or ''}
end
minute = redis.call('INCR', KEYS[1])
daily = redis.call('INCR', KEYS[2])
if minute == 1 then redis.call('EXPIRE', KEYS[1], ARGV[8]) end
if daily == 1 then redis.call('EXPIRE', KEYS[2], ARGV[8]) end
if reservation > 0 then
  globalBytes = redis.call('INCRBY', KEYS[3], reservation)
  redis.call('EXPIRE', KEYS[3], ARGV[8])
end
redis.call('ZADD', KEYS[4], ARGV[7], ARGV[9])
redis.call('ZADD', KEYS[5], ARGV[7], ARGV[9])
redis.call('HSET', KEYS[6],
  'state', 'queued',
  'minuteKey', KEYS[1],
  'dailyKey', KEYS[2],
  'bytesKey', KEYS[3],
  'globalQueuedKey', KEYS[4],
  'ipQueuedKey', KEYS[5],
  'ipActiveKey', KEYS[8],
  'artifactKey', KEYS[7],
  'reservation', reservation,
  'cacheHit', artifact and 1 or 0)
redis.call('EXPIRE', KEYS[6], ARGV[10])
return {1, 0, minute, daily, globalQueued + 1, globalBytes, artifactRaw or ''}
`;

const READ_QUOTA_SCRIPT = `
return {
  tonumber(redis.call('GET', KEYS[1]) or '0'),
  tonumber(redis.call('GET', KEYS[2]) or '0'),
  redis.call('ZCARD', KEYS[3]),
  tonumber(redis.call('GET', KEYS[4]) or '0')
}
`;

const ROLLBACK_SCRIPT = `
if redis.call('HGET', KEYS[1], 'state') ~= 'queued' then return 0 end
local minuteKey = redis.call('HGET', KEYS[1], 'minuteKey')
local dailyKey = redis.call('HGET', KEYS[1], 'dailyKey')
local bytesKey = redis.call('HGET', KEYS[1], 'bytesKey')
local globalQueuedKey = redis.call('HGET', KEYS[1], 'globalQueuedKey')
local ipQueuedKey = redis.call('HGET', KEYS[1], 'ipQueuedKey')
local reservation = tonumber(redis.call('HGET', KEYS[1], 'reservation') or '0')
local function decrement(key, amount)
  local current = tonumber(redis.call('GET', key) or '0')
  redis.call('SET', key, math.max(0, current - amount), 'KEEPTTL')
end
decrement(minuteKey, 1)
decrement(dailyKey, 1)
if reservation > 0 then decrement(bytesKey, reservation) end
redis.call('ZREM', globalQueuedKey, ARGV[1])
redis.call('ZREM', ipQueuedKey, ARGV[1])
redis.call('DEL', KEYS[1])
return 1
`;

const MARK_ACTIVE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'state') ~= 'queued' then return 0 end
local globalQueuedKey = redis.call('HGET', KEYS[1], 'globalQueuedKey')
local ipQueuedKey = redis.call('HGET', KEYS[1], 'ipQueuedKey')
local ipActiveKey = redis.call('HGET', KEYS[1], 'ipActiveKey')
redis.call('ZREM', globalQueuedKey, ARGV[1])
redis.call('ZREM', ipQueuedKey, ARGV[1])
redis.call('SET', ipActiveKey, ARGV[1], 'EX', ARGV[2])
redis.call('HSET', KEYS[1], 'state', 'active')
return 1
`;

const MARK_RETRY_SCRIPT = `
if redis.call('HGET', KEYS[1], 'state') ~= 'active' then return 0 end
local globalQueuedKey = redis.call('HGET', KEYS[1], 'globalQueuedKey')
local ipQueuedKey = redis.call('HGET', KEYS[1], 'ipQueuedKey')
local ipActiveKey = redis.call('HGET', KEYS[1], 'ipActiveKey')
if redis.call('GET', ipActiveKey) == ARGV[1] then redis.call('DEL', ipActiveKey) end
redis.call('ZADD', globalQueuedKey, ARGV[2], ARGV[1])
redis.call('ZADD', ipQueuedKey, ARGV[2], ARGV[1])
redis.call('HSET', KEYS[1], 'state', 'queued')
return 1
`;

const SETTLE_SCRIPT = `
local state = redis.call('HGET', KEYS[1], 'state')
if not state or state == 'settled' then return 0 end
local globalQueuedKey = redis.call('HGET', KEYS[1], 'globalQueuedKey')
local ipQueuedKey = redis.call('HGET', KEYS[1], 'ipQueuedKey')
local ipActiveKey = redis.call('HGET', KEYS[1], 'ipActiveKey')
local bytesKey = redis.call('HGET', KEYS[1], 'bytesKey')
local artifactKey = redis.call('HGET', KEYS[1], 'artifactKey')
local reservation = tonumber(redis.call('HGET', KEYS[1], 'reservation') or '0')
local cacheHit = tonumber(redis.call('HGET', KEYS[1], 'cacheHit') or '0')
redis.call('ZREM', globalQueuedKey, ARGV[1])
redis.call('ZREM', ipQueuedKey, ARGV[1])
if redis.call('GET', ipActiveKey) == ARGV[1] then redis.call('DEL', ipActiveKey) end
if cacheHit == 0 then
  local current = tonumber(redis.call('GET', bytesKey) or '0')
  local actual = ARGV[2] == 'completed' and tonumber(ARGV[3]) or 0
  redis.call('SET', bytesKey, math.max(0, current - reservation + actual), 'KEEPTTL')
  if ARGV[2] == 'completed' and tonumber(ARGV[5]) > 0 then
    redis.call('SET', artifactKey, ARGV[4], 'PX', ARGV[5])
  end
end
redis.call('HSET', KEYS[1], 'state', 'settled')
return 1
`;

export function createRedisDownloadAccountingStore(
  redis: RedisLike,
  prefix = 'download-accounting',
): DownloadAccountingStore {
  const hashed = (value: string) => createHash('sha256').update(value).digest('hex');
  const taskKey = (taskId: string) => `${prefix}:task:${taskId}`;
  const artifactKey = (cacheKey: string) => `${prefix}:artifact:${hashed(cacheKey)}`;

  return {
    async admit(input) {
      const window = quotaWindowAt(input.now);
      const clientKey = hashed(input.clientIp);
      const reservation = input.estimatedBytes ?? DOWNLOAD_UNKNOWN_SIZE_RESERVATION;
      const raw = await redis.eval(
        ADMIT_SCRIPT,
        8,
        `${prefix}:quota:minute:${clientKey}:${window.minute}`,
        `${prefix}:quota:daily:${clientKey}:${window.day}`,
        `${prefix}:bytes:${window.day}`,
        `${prefix}:queued:global`,
        `${prefix}:queued:ip:${clientKey}`,
        taskKey(input.taskId),
        artifactKey(input.cacheKey),
        `${prefix}:active:ip:${clientKey}`,
        DOWNLOAD_MINUTE_LIMIT,
        DOWNLOAD_DAILY_LIMIT,
        2,
        DOWNLOAD_GLOBAL_QUEUE_LIMIT,
        DOWNLOAD_GLOBAL_DAILY_BYTES_LIMIT,
        reservation,
        input.now,
        COUNTER_TTL_SECONDS,
        input.taskId,
        TASK_TTL_SECONDS,
      );
      const [allowed, rejection, minute, daily, queued, bytes, artifactRaw] = rawNumbers(raw);
      const quota = createQuota(minute, daily, queued, bytes, window.resetsAt);
      if (allowed === 1) {
        const artifact = parseArtifact(artifactRaw);
        return artifact ? { allowed: true, artifact, quota } : { allowed: true, quota };
      }
      const limit = rejectionToLimit(rejection);
      return {
        allowed: false,
        limit,
        quota,
        retryAfterSeconds: retryAfter(limit, window, input.now),
      };
    },
    async getQuota(clientIp, now) {
      const window = quotaWindowAt(now);
      const clientKey = hashed(clientIp);
      const raw = await redis.eval(
        READ_QUOTA_SCRIPT,
        4,
        `${prefix}:quota:minute:${clientKey}:${window.minute}`,
        `${prefix}:quota:daily:${clientKey}:${window.day}`,
        `${prefix}:queued:global`,
        `${prefix}:bytes:${window.day}`,
      );
      const [minute, daily, queued, bytes] = rawNumbers(raw);
      return createQuota(minute, daily, queued, bytes, window.resetsAt);
    },
    async markActive(taskId) {
      await redis.eval(MARK_ACTIVE_SCRIPT, 1, taskKey(taskId), taskId, 30 * 60);
    },
    async markRetry(taskId, now) {
      await redis.eval(MARK_RETRY_SCRIPT, 1, taskKey(taskId), taskId, now);
    },
    async rollbackAdmission(taskId) {
      await redis.eval(ROLLBACK_SCRIPT, 1, taskKey(taskId), taskId);
    },
    async settleCancelled(taskId) {
      await settle(taskId, 'cancelled');
    },
    async settleCompleted(taskId, artifact) {
      await settle(taskId, 'completed', artifact);
    },
    async settleFailed(taskId) {
      await settle(taskId, 'failed');
    },
  };

  async function settle(
    taskId: string,
    status: 'cancelled' | 'completed' | 'failed',
    artifact?: ReusableArtifact,
  ): Promise<void> {
    const ttlMs = artifact ? Math.max(0, artifact.expiresAt - Date.now()) : 0;
    await redis.eval(
      SETTLE_SCRIPT,
      1,
      taskKey(taskId),
      taskId,
      status,
      artifact?.fileSize ?? 0,
      artifact ? JSON.stringify(artifact) : '',
      ttlMs,
    );
  }
}

function rawNumbers(raw: unknown): [number, number, number, number, number, number, unknown] {
  const values = Array.isArray(raw) ? raw : [];
  return [
    Number(values[0] ?? 0),
    Number(values[1] ?? 0),
    Number(values[2] ?? 0),
    Number(values[3] ?? 0),
    Number(values[4] ?? 0),
    Number(values[5] ?? 0),
    values[6],
  ];
}

function parseArtifact(raw: unknown): ReusableArtifact | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    const artifact = JSON.parse(raw) as ReusableArtifact;
    if (
      typeof artifact.expiresAt === 'number' &&
      typeof artifact.fileName === 'string' &&
      typeof artifact.fileSize === 'number' &&
      typeof artifact.storageTaskId === 'string'
    ) {
      return artifact;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function rejectionToLimit(value: number): AdmissionFailure {
  if (value === 1) return 'minute';
  if (value === 2) return 'daily';
  if (value === 3) return 'ip_queue';
  if (value === 4) return 'global_queue';
  return 'global_bytes';
}

interface QuotaWindow {
  day: number;
  minute: number;
  resetsAt: string;
  resetsAtMs: number;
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

function createQuota(
  minute: number,
  daily: number,
  globalQueued: number,
  globalBytes: number,
  resetsAt: string,
): DownloadQuota {
  return {
    dailyRemaining: Math.max(0, DOWNLOAD_DAILY_LIMIT - daily),
    globalBytesRemaining: Math.max(0, DOWNLOAD_GLOBAL_DAILY_BYTES_LIMIT - globalBytes),
    globalQueueRemaining: Math.max(0, DOWNLOAD_GLOBAL_QUEUE_LIMIT - globalQueued),
    minuteRemaining: Math.max(0, DOWNLOAD_MINUTE_LIMIT - minute),
    resetsAt,
  };
}

function retryAfter(limit: AdmissionFailure, window: QuotaWindow, now: number): number {
  if (limit === 'minute') return Math.ceil(((window.minute + 1) * MINUTE_MS - now) / 1_000);
  if (limit === 'daily' || limit === 'global_bytes') {
    return Math.ceil((window.resetsAtMs - now) / 1_000);
  }
  return DOWNLOAD_QUEUE_RETRY_SECONDS;
}
