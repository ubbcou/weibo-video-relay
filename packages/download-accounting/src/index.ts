import { createHash } from 'node:crypto';

import { DOWNLOAD_MAX_FILE_BYTES, type DownloadQuota } from '@ifnet/contracts';

export type { DownloadQuota } from '@ifnet/contracts';

export const DOWNLOAD_DAILY_LIMIT = 5;
export const DOWNLOAD_MINUTE_LIMIT = 5;
export const DOWNLOAD_GLOBAL_QUEUE_LIMIT = 50;
export const DOWNLOAD_GLOBAL_DAILY_BYTES_LIMIT = 10 * 1024 * 1024 * 1024;
export const DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES = 10 * 1024 * 1024 * 1024;
export const DOWNLOAD_UNKNOWN_SIZE_RESERVATION = DOWNLOAD_MAX_FILE_BYTES;
export const DOWNLOAD_QUEUE_RETRY_SECONDS = 2;
export const DOWNLOAD_ADMISSION_LEASE_MS = 30_000;

export interface DownloadRateLimits {
  dailyLimit: number;
  minuteLimit: number;
}

export interface DownloadAccountingOptions {
  resolveRateLimits?: (usageSubject: string) => DownloadRateLimits | undefined;
}

export function parseOptionalPositiveNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export interface DownloadStorageCapacity {
  full: boolean;
  remainingBytes: number;
  usedBytes: number;
}

export function getDownloadStorageCapacity(input: {
  measuredDirectoryBytes: number;
  reservedBytes: number;
  storedBytes: number;
}): DownloadStorageCapacity {
  const usedBytes =
    Math.max(0, input.measuredDirectoryBytes, input.storedBytes) + Math.max(0, input.reservedBytes);
  return {
    full: usedBytes >= DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES,
    remainingBytes: Math.max(0, DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES - usedBytes),
    usedBytes,
  };
}

const MINUTE_MS = 60_000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const COUNTER_TTL_SECONDS = 3 * 24 * 60 * 60;
const TASK_TTL_SECONDS = 2 * 24 * 60 * 60;
const DOWNLOAD_SUBJECT_QUEUED_LIMIT = 2;
const DOWNLOAD_SUBJECT_OUTSTANDING_LIMIT = 3;
const DOWNLOAD_GLOBAL_OUTSTANDING_LIMIT = DOWNLOAD_GLOBAL_QUEUE_LIMIT + 1;

export interface ReusableArtifact {
  expiresAt: number;
  fileName: string;
  fileSize: number;
  storageTaskId: string;
}

export type AdmissionFailure =
  | 'daily'
  | 'disk_pressure'
  | 'global_bytes'
  | 'global_queue'
  | 'subject_queue'
  | 'minute'
  | 'storage_capacity';

export type AdmissionDecision =
  | {
      allowed: true;
      artifact?: ReusableArtifact;
      quota: DownloadQuota;
      reuseSourceTaskId?: string;
    }
  | {
      allowed: false;
      limit: AdmissionFailure;
      quota: DownloadQuota;
      retryAfterSeconds: number;
    };

export interface DownloadAccountingStore {
  admit(input: {
    cacheKey: string;
    estimatedBytes: number | null;
    now: number;
    pendingExpiresAt: number;
    rateLimits?: DownloadRateLimits;
    taskId: string;
    usageSubject: string;
  }): Promise<AdmissionDecision>;
  commitAdmission(taskId: string): Promise<void>;
  getExpiredAdmissions(now: number, limit: number): Promise<string[]>;
  getQuota(
    usageSubject: string,
    now: number,
    rateLimits?: DownloadRateLimits,
  ): Promise<DownloadQuota>;
  getRecoveryTaskIds(): Promise<string[]>;
  getStorageCapacity(measuredDirectoryBytes: number): Promise<DownloadStorageCapacity>;
  getTaskState(taskId: string): Promise<'active' | 'pending' | 'queued' | 'settled' | null>;
  invalidateArtifact(cacheKey: string, storageTaskId: string): Promise<void>;
  markActive(taskId: string): Promise<void>;
  prepareSourceCancellation(cacheKey: string, taskId: string): Promise<boolean>;
  releaseReuseFollower(sourceTaskId: string, taskId: string): Promise<void>;
  rollbackAdmission(taskId: string): Promise<void>;
  releaseStorage(taskId: string): Promise<void>;
  reserveStorage(input: {
    measuredDirectoryBytes: number;
    reservationBytes: number;
    taskId: string;
  }): Promise<boolean>;
  settleCancelled(taskId: string): Promise<void>;
  settleCompleted(taskId: string, artifact: ReusableArtifact): Promise<void>;
  settleFailed(taskId: string): Promise<void>;
  settleReused(taskId: string): Promise<void>;
}

interface RedisLike {
  eval(script: string, numberOfKeys: number, ...args: Array<number | string>): Promise<unknown>;
  scan(
    cursor: string,
    match: 'MATCH',
    pattern: string,
    count: 'COUNT',
    size: number,
  ): Promise<[string, string[]]>;
}

const ADMIT_SCRIPT = `
local minute = tonumber(redis.call('GET', KEYS[1]) or '0')
local daily = tonumber(redis.call('GET', KEYS[2]) or '0')
local globalBytes = tonumber(redis.call('GET', KEYS[3]) or '0')
local subjectQueued = redis.call('ZCARD', KEYS[5])
local globalQueued = redis.call('ZCARD', KEYS[4])
local globalOutstanding = redis.call('ZCARD', KEYS[8])
local subjectOutstanding = redis.call('ZCARD', KEYS[9])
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
local reuseSourceTaskId = ''
if not artifact then reuseSourceTaskId = redis.call('GET', KEYS[11]) or '' end
local reused = artifact or reuseSourceTaskId ~= ''
local reservation = reused and 0 or tonumber(ARGV[6])
local rejection = 0
if minute >= tonumber(ARGV[1]) then rejection = 1
elseif daily >= tonumber(ARGV[2]) then rejection = 2
elseif subjectQueued >= tonumber(ARGV[3]) or subjectOutstanding >= tonumber(ARGV[11]) then rejection = 3
elseif globalQueued >= tonumber(ARGV[4]) or globalOutstanding >= tonumber(ARGV[12]) then rejection = 4
elseif globalBytes + reservation > tonumber(ARGV[5]) then rejection = 5
end
if rejection ~= 0 then
  return {0, rejection, minute, daily, globalQueued, globalBytes, globalOutstanding, artifactRaw or ''}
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
redis.call('ZADD', KEYS[8], ARGV[7], ARGV[9])
redis.call('ZADD', KEYS[9], ARGV[7], ARGV[9])
redis.call('ZADD', KEYS[10], ARGV[13], ARGV[9])
if not reused then redis.call('SET', KEYS[11], ARGV[9], 'EX', ARGV[10]) end
local followerKey = ''
if reuseSourceTaskId ~= '' then
  followerKey = ARGV[14] .. reuseSourceTaskId
  redis.call('SADD', followerKey, ARGV[9])
  redis.call('EXPIRE', followerKey, ARGV[10])
end
redis.call('HSET', KEYS[6],
  'state', 'pending',
  'minuteKey', KEYS[1],
  'dailyKey', KEYS[2],
  'bytesKey', KEYS[3],
  'globalQueuedKey', KEYS[4],
  'subjectQueuedKey', KEYS[5],
  'globalOutstandingKey', KEYS[8],
  'subjectOutstandingKey', KEYS[9],
  'pendingAdmissionsKey', KEYS[10],
  'artifactKey', KEYS[7],
  'generationKey', KEYS[11],
  'followerKey', followerKey,
  'reservation', reservation,
  'cacheHit', reused and 1 or 0)
redis.call('EXPIRE', KEYS[6], ARGV[10])
return {1, 0, minute, daily, globalQueued + 1, globalBytes, globalOutstanding + 1, artifactRaw or '', reuseSourceTaskId}
`;

const READ_QUOTA_SCRIPT = `
return {
  tonumber(redis.call('GET', KEYS[1]) or '0'),
  tonumber(redis.call('GET', KEYS[2]) or '0'),
  redis.call('ZCARD', KEYS[3]),
  tonumber(redis.call('GET', KEYS[4]) or '0'),
  redis.call('ZCARD', KEYS[5])
}
`;

const ROLLBACK_SCRIPT = `
if redis.call('HGET', KEYS[1], 'state') ~= 'pending' then return 0 end
local minuteKey = redis.call('HGET', KEYS[1], 'minuteKey')
local dailyKey = redis.call('HGET', KEYS[1], 'dailyKey')
local bytesKey = redis.call('HGET', KEYS[1], 'bytesKey')
local globalQueuedKey = redis.call('HGET', KEYS[1], 'globalQueuedKey')
local subjectQueuedKey = redis.call('HGET', KEYS[1], 'subjectQueuedKey') or redis.call('HGET', KEYS[1], 'ipQueuedKey')
local globalOutstandingKey = redis.call('HGET', KEYS[1], 'globalOutstandingKey')
local subjectOutstandingKey = redis.call('HGET', KEYS[1], 'subjectOutstandingKey') or redis.call('HGET', KEYS[1], 'ipOutstandingKey')
local pendingAdmissionsKey = redis.call('HGET', KEYS[1], 'pendingAdmissionsKey')
local generationKey = redis.call('HGET', KEYS[1], 'generationKey')
local followerKey = redis.call('HGET', KEYS[1], 'followerKey')
local reservation = tonumber(redis.call('HGET', KEYS[1], 'reservation') or '0')
local function decrement(key, amount)
  local current = tonumber(redis.call('GET', key) or '0')
  redis.call('SET', key, math.max(0, current - amount), 'KEEPTTL')
end
decrement(minuteKey, 1)
decrement(dailyKey, 1)
if reservation > 0 then decrement(bytesKey, reservation) end
redis.call('ZREM', globalQueuedKey, ARGV[1])
redis.call('ZREM', subjectQueuedKey, ARGV[1])
redis.call('ZREM', globalOutstandingKey, ARGV[1])
redis.call('ZREM', subjectOutstandingKey, ARGV[1])
redis.call('ZREM', pendingAdmissionsKey, ARGV[1])
if generationKey and redis.call('GET', generationKey) == ARGV[1] then redis.call('DEL', generationKey) end
if followerKey and followerKey ~= '' then redis.call('SREM', followerKey, ARGV[1]) end
local storageBytes = tonumber(redis.call('HGET', KEYS[4], 'bytes') or '0')
local storageState = redis.call('HGET', KEYS[4], 'state')
if storageState then
  local storageCounterKey = storageState == 'stored' and KEYS[2] or KEYS[3]
  local storageCounter = tonumber(redis.call('GET', storageCounterKey) or '0')
  redis.call('SET', storageCounterKey, math.max(0, storageCounter - storageBytes))
  redis.call('DEL', KEYS[4])
end
redis.call('DEL', KEYS[1])
return 1
`;

const COMMIT_ADMISSION_SCRIPT = `
if redis.call('HGET', KEYS[1], 'state') ~= 'pending' then return 0 end
local pendingAdmissionsKey = redis.call('HGET', KEYS[1], 'pendingAdmissionsKey')
redis.call('ZREM', pendingAdmissionsKey, ARGV[1])
redis.call('HSET', KEYS[1], 'state', 'queued')
return 1
`;

const EXPIRED_ADMISSIONS_SCRIPT = `
return redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
`;

const MARK_ACTIVE_SCRIPT = `
local state = redis.call('HGET', KEYS[1], 'state')
if state ~= 'pending' and state ~= 'queued' then return 0 end
local globalQueuedKey = redis.call('HGET', KEYS[1], 'globalQueuedKey')
local subjectQueuedKey = redis.call('HGET', KEYS[1], 'subjectQueuedKey') or redis.call('HGET', KEYS[1], 'ipQueuedKey')
local pendingAdmissionsKey = redis.call('HGET', KEYS[1], 'pendingAdmissionsKey')
redis.call('ZREM', globalQueuedKey, ARGV[1])
redis.call('ZREM', subjectQueuedKey, ARGV[1])
redis.call('ZREM', pendingAdmissionsKey, ARGV[1])
redis.call('HSET', KEYS[1], 'state', 'active')
return 1
`;

const SETTLE_SCRIPT = `
local state = redis.call('HGET', KEYS[1], 'state')
if not state or state == 'settled' then return 0 end
local globalQueuedKey = redis.call('HGET', KEYS[1], 'globalQueuedKey')
local subjectQueuedKey = redis.call('HGET', KEYS[1], 'subjectQueuedKey') or redis.call('HGET', KEYS[1], 'ipQueuedKey')
local globalOutstandingKey = redis.call('HGET', KEYS[1], 'globalOutstandingKey')
local subjectOutstandingKey = redis.call('HGET', KEYS[1], 'subjectOutstandingKey') or redis.call('HGET', KEYS[1], 'ipOutstandingKey')
local pendingAdmissionsKey = redis.call('HGET', KEYS[1], 'pendingAdmissionsKey')
local bytesKey = redis.call('HGET', KEYS[1], 'bytesKey')
local artifactKey = redis.call('HGET', KEYS[1], 'artifactKey')
local generationKey = redis.call('HGET', KEYS[1], 'generationKey')
local reservation = tonumber(redis.call('HGET', KEYS[1], 'reservation') or '0')
local cacheHit = tonumber(redis.call('HGET', KEYS[1], 'cacheHit') or '0')
redis.call('ZREM', globalQueuedKey, ARGV[1])
redis.call('ZREM', subjectQueuedKey, ARGV[1])
redis.call('ZREM', globalOutstandingKey, ARGV[1])
redis.call('ZREM', subjectOutstandingKey, ARGV[1])
redis.call('ZREM', pendingAdmissionsKey, ARGV[1])
if cacheHit == 0 then
  local current = tonumber(redis.call('GET', bytesKey) or '0')
  local actual = ARGV[2] == 'completed' and tonumber(ARGV[3]) or 0
  redis.call('SET', bytesKey, math.max(0, current - reservation + actual), 'KEEPTTL')
  if ARGV[2] == 'completed' and tonumber(ARGV[5]) > 0 then
    redis.call('SET', artifactKey, ARGV[4], 'PX', ARGV[5])
  end
end
if generationKey and redis.call('GET', generationKey) == ARGV[1] then redis.call('DEL', generationKey) end
local storageBytes = tonumber(redis.call('HGET', KEYS[4], 'bytes') or '0')
local storageState = redis.call('HGET', KEYS[4], 'state')
if storageState then
  local actualStorage = ARGV[2] == 'completed' and tonumber(ARGV[3]) or 0
  local storageCounterKey = storageState == 'stored' and KEYS[2] or KEYS[3]
  local storageCounter = tonumber(redis.call('GET', storageCounterKey) or '0')
  redis.call('SET', storageCounterKey, math.max(0, storageCounter - storageBytes))
  if ARGV[2] == 'completed' then
    redis.call('INCRBY', KEYS[2], actualStorage)
    redis.call('HSET', KEYS[4], 'bytes', actualStorage, 'state', 'stored')
    redis.call('EXPIRE', KEYS[4], ARGV[6])
  else
    redis.call('DEL', KEYS[4])
  end
end
redis.call('HSET', KEYS[1], 'state', 'settled')
return 1
`;

const PREPARE_SOURCE_CANCELLATION_SCRIPT = `
local hasFollowers = redis.call('SCARD', KEYS[2]) > 0
if redis.call('GET', KEYS[1]) == ARGV[1] and not hasFollowers then
  redis.call('DEL', KEYS[1])
end
return hasFollowers and 1 or 0
`;

const RELEASE_REUSE_FOLLOWER_SCRIPT = `
return redis.call('SREM', KEYS[1], ARGV[1])
`;

const INVALIDATE_ARTIFACT_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, artifact = pcall(cjson.decode, raw)
if not ok or artifact.storageTaskId == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const RESERVE_STORAGE_SCRIPT = `
local existing = redis.call('EXISTS', KEYS[3])
if existing == 1 then return 1 end
local stored = tonumber(redis.call('GET', KEYS[1]) or '0')
local reserved = tonumber(redis.call('GET', KEYS[2]) or '0')
local measured = tonumber(ARGV[1])
local reservation = tonumber(ARGV[2])
if math.max(stored, measured) + reserved + reservation > tonumber(ARGV[3]) then return 0 end
redis.call('INCRBY', KEYS[2], reservation)
redis.call('HSET', KEYS[3], 'bytes', reservation, 'state', 'reserved')
redis.call('EXPIRE', KEYS[3], ARGV[4])
return 1
`;

const RELEASE_STORAGE_SCRIPT = `
local bytes = tonumber(redis.call('HGET', KEYS[3], 'bytes') or '0')
local state = redis.call('HGET', KEYS[3], 'state')
if not state then return 0 end
local counterKey = state == 'stored' and KEYS[1] or KEYS[2]
local counter = tonumber(redis.call('GET', counterKey) or '0')
redis.call('SET', counterKey, math.max(0, counter - bytes))
redis.call('DEL', KEYS[3])
return 1
`;

const READ_STORAGE_CAPACITY_SCRIPT = `
return {
  tonumber(redis.call('GET', KEYS[1]) or '0'),
  tonumber(redis.call('GET', KEYS[2]) or '0')
}
`;

const READ_TASK_STATE_SCRIPT = `
return redis.call('HGET', KEYS[1], 'state')
`;

export function createRedisDownloadAccountingStore(
  redis: RedisLike,
  prefix = 'download-accounting',
  options: DownloadAccountingOptions = {},
): DownloadAccountingStore {
  const hashed = (value: string) => createHash('sha256').update(value).digest('hex');
  const taskKey = (taskId: string) => `${prefix}:task:${taskId}`;
  const artifactKey = (cacheKey: string) => `${prefix}:artifact:${hashed(cacheKey)}`;
  const generationKey = (cacheKey: string) => `${prefix}:generation:${hashed(cacheKey)}`;
  const followersKey = (taskId: string) => `${prefix}:followers:${taskId}`;
  const pendingAdmissionsKey = `${prefix}:admissions:pending`;
  const reservedStorageKey = `${prefix}:storage:reserved-bytes`;
  const storedStorageKey = `${prefix}:storage:stored-bytes`;
  const storageTaskKey = (taskId: string) => `${prefix}:storage:task:${taskId}`;

  return {
    async admit(input) {
      const window = quotaWindowAt(input.now);
      const subjectKey = hashed(input.usageSubject);
      const rateLimits = input.rateLimits ?? resolveRateLimits(options, input.usageSubject);
      const reservation = input.estimatedBytes ?? DOWNLOAD_UNKNOWN_SIZE_RESERVATION;
      const command = createAdmissionCommand({
        artifactKey: artifactKey(input.cacheKey),
        bytesKey: `${prefix}:bytes:${window.day}`,
        dailyKey: `${prefix}:quota:daily:${subjectKey}:${window.day}`,
        globalOutstandingKey: `${prefix}:outstanding:global`,
        globalQueuedKey: `${prefix}:queued:global`,
        generationKey: generationKey(input.cacheKey),
        reuseFollowersKeyPrefix: `${prefix}:followers:`,
        minuteKey: `${prefix}:quota:minute:${subjectKey}:${window.minute}`,
        now: input.now,
        pendingAdmissionsKey,
        pendingExpiresAt: input.pendingExpiresAt,
        rateLimits,
        reservation,
        subjectOutstandingKey: `${prefix}:outstanding:subject:${subjectKey}`,
        subjectQueuedKey: `${prefix}:queued:subject:${subjectKey}`,
        taskId: input.taskId,
        taskKey: taskKey(input.taskId),
      });
      const raw = await redis.eval(
        ADMIT_SCRIPT,
        command.keys.length,
        ...command.keys,
        ...command.arguments,
      );
      const result = decodeAdmissionResult(raw);
      const quota = createQuota(
        result.minuteCount,
        result.dailyCount,
        result.globalQueued,
        result.globalBytes,
        result.globalOutstanding,
        window.resetsAt,
        rateLimits,
      );
      if (result.allowed) {
        const artifact = parseArtifact(result.artifactRaw);
        if (artifact) return { allowed: true, artifact, quota };
        return result.reuseSourceTaskId
          ? { allowed: true, quota, reuseSourceTaskId: result.reuseSourceTaskId }
          : { allowed: true, quota };
      }
      const limit = rejectionToLimit(result.rejection);
      return {
        allowed: false,
        limit,
        quota,
        retryAfterSeconds: retryAfter(limit, window, input.now),
      };
    },
    async commitAdmission(taskId) {
      await redis.eval(COMMIT_ADMISSION_SCRIPT, 1, taskKey(taskId), taskId);
    },
    async getExpiredAdmissions(now, limit) {
      const raw = await redis.eval(EXPIRED_ADMISSIONS_SCRIPT, 1, pendingAdmissionsKey, now, limit);
      return rawValues(raw).filter((value): value is string => typeof value === 'string');
    },
    async getQuota(usageSubject, now, configuredRateLimits) {
      const window = quotaWindowAt(now);
      const subjectKey = hashed(usageSubject);
      const rateLimits = configuredRateLimits ?? resolveRateLimits(options, usageSubject);
      const raw = await redis.eval(
        READ_QUOTA_SCRIPT,
        5,
        `${prefix}:quota:minute:${subjectKey}:${window.minute}`,
        `${prefix}:quota:daily:${subjectKey}:${window.day}`,
        `${prefix}:queued:global`,
        `${prefix}:bytes:${window.day}`,
        `${prefix}:outstanding:global`,
      );
      const result = decodeQuotaResult(raw);
      return createQuota(
        result.minuteCount,
        result.dailyCount,
        result.globalQueued,
        result.globalBytes,
        result.globalOutstanding,
        window.resetsAt,
        rateLimits,
      );
    },
    async getRecoveryTaskIds() {
      const [taskKeys, storageKeys] = await Promise.all([
        scanKeys(redis, `${prefix}:task:*`),
        scanKeys(redis, `${prefix}:storage:task:*`),
      ]);
      return [
        ...new Set([
          ...taskKeys.map((key) => key.slice(`${prefix}:task:`.length)),
          ...storageKeys.map((key) => key.slice(`${prefix}:storage:task:`.length)),
        ]),
      ];
    },
    async getStorageCapacity(measuredDirectoryBytes) {
      const raw = rawValues(
        await redis.eval(READ_STORAGE_CAPACITY_SCRIPT, 2, storedStorageKey, reservedStorageKey),
      );
      return getDownloadStorageCapacity({
        measuredDirectoryBytes,
        reservedBytes: Number(raw[1] ?? 0),
        storedBytes: Number(raw[0] ?? 0),
      });
    },
    async getTaskState(taskId) {
      const raw = await redis.eval(READ_TASK_STATE_SCRIPT, 1, taskKey(taskId));
      return raw === 'active' || raw === 'pending' || raw === 'queued' || raw === 'settled'
        ? raw
        : null;
    },
    async invalidateArtifact(cacheKey, storageTaskId) {
      await redis.eval(INVALIDATE_ARTIFACT_SCRIPT, 1, artifactKey(cacheKey), storageTaskId);
    },
    async markActive(taskId) {
      await redis.eval(MARK_ACTIVE_SCRIPT, 1, taskKey(taskId), taskId);
    },
    async prepareSourceCancellation(cacheKey, taskId) {
      const raw = await redis.eval(
        PREPARE_SOURCE_CANCELLATION_SCRIPT,
        2,
        generationKey(cacheKey),
        followersKey(taskId),
        taskId,
      );
      return Number(raw) === 1;
    },
    async releaseReuseFollower(sourceTaskId, taskId) {
      await redis.eval(RELEASE_REUSE_FOLLOWER_SCRIPT, 1, followersKey(sourceTaskId), taskId);
    },
    async rollbackAdmission(taskId) {
      await redis.eval(
        ROLLBACK_SCRIPT,
        4,
        taskKey(taskId),
        storedStorageKey,
        reservedStorageKey,
        storageTaskKey(taskId),
        taskId,
      );
    },
    async releaseStorage(taskId) {
      await redis.eval(
        RELEASE_STORAGE_SCRIPT,
        3,
        storedStorageKey,
        reservedStorageKey,
        storageTaskKey(taskId),
      );
    },
    async reserveStorage(input) {
      const raw = await redis.eval(
        RESERVE_STORAGE_SCRIPT,
        3,
        storedStorageKey,
        reservedStorageKey,
        storageTaskKey(input.taskId),
        input.measuredDirectoryBytes,
        input.reservationBytes,
        DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES,
        TASK_TTL_SECONDS,
      );
      return Number(raw) === 1;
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
    async settleReused(taskId) {
      await settle(taskId, 'reused');
    },
  };

  async function settle(
    taskId: string,
    status: 'cancelled' | 'completed' | 'failed' | 'reused',
    artifact?: ReusableArtifact,
  ): Promise<void> {
    const ttlMs = artifact ? Math.max(0, artifact.expiresAt - Date.now()) : 0;
    await redis.eval(
      SETTLE_SCRIPT,
      4,
      taskKey(taskId),
      storedStorageKey,
      reservedStorageKey,
      storageTaskKey(taskId),
      taskId,
      status,
      artifact?.fileSize ?? 0,
      artifact ? JSON.stringify(artifact) : '',
      ttlMs,
      TASK_TTL_SECONDS,
    );
  }
}

async function scanKeys(redis: RedisLike, pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [nextCursor, page] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    keys.push(...page);
    cursor = nextCursor;
  } while (cursor !== '0');
  return keys;
}

function createAdmissionCommand(input: {
  artifactKey: string;
  bytesKey: string;
  dailyKey: string;
  globalOutstandingKey: string;
  globalQueuedKey: string;
  generationKey: string;
  minuteKey: string;
  now: number;
  pendingAdmissionsKey: string;
  pendingExpiresAt: number;
  rateLimits: DownloadRateLimits;
  reservation: number;
  reuseFollowersKeyPrefix: string;
  subjectOutstandingKey: string;
  subjectQueuedKey: string;
  taskId: string;
  taskKey: string;
}): { arguments: Array<number | string>; keys: string[] } {
  return {
    keys: [
      input.minuteKey,
      input.dailyKey,
      input.bytesKey,
      input.globalQueuedKey,
      input.subjectQueuedKey,
      input.taskKey,
      input.artifactKey,
      input.globalOutstandingKey,
      input.subjectOutstandingKey,
      input.pendingAdmissionsKey,
      input.generationKey,
    ],
    arguments: [
      input.rateLimits.minuteLimit,
      input.rateLimits.dailyLimit,
      DOWNLOAD_SUBJECT_QUEUED_LIMIT,
      DOWNLOAD_GLOBAL_QUEUE_LIMIT,
      DOWNLOAD_GLOBAL_DAILY_BYTES_LIMIT,
      input.reservation,
      input.now,
      COUNTER_TTL_SECONDS,
      input.taskId,
      TASK_TTL_SECONDS,
      DOWNLOAD_SUBJECT_OUTSTANDING_LIMIT,
      DOWNLOAD_GLOBAL_OUTSTANDING_LIMIT,
      input.pendingExpiresAt,
      input.reuseFollowersKeyPrefix,
    ],
  };
}

function rawValues(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : [];
}

function decodeAdmissionResult(raw: unknown): {
  allowed: boolean;
  artifactRaw: unknown;
  dailyCount: number;
  globalBytes: number;
  globalOutstanding: number;
  globalQueued: number;
  minuteCount: number;
  rejection: number;
  reuseSourceTaskId: string;
} {
  const values = rawValues(raw);
  return {
    allowed: Number(values[0] ?? 0) === 1,
    rejection: Number(values[1] ?? 0),
    minuteCount: Number(values[2] ?? 0),
    dailyCount: Number(values[3] ?? 0),
    globalQueued: Number(values[4] ?? 0),
    globalBytes: Number(values[5] ?? 0),
    globalOutstanding: Number(values[6] ?? 0),
    artifactRaw: values[7],
    reuseSourceTaskId: typeof values[8] === 'string' ? values[8] : '',
  };
}

function decodeQuotaResult(raw: unknown): {
  dailyCount: number;
  globalBytes: number;
  globalOutstanding: number;
  globalQueued: number;
  minuteCount: number;
} {
  const values = Array.isArray(raw) ? raw : [];
  return {
    minuteCount: Number(values[0] ?? 0),
    dailyCount: Number(values[1] ?? 0),
    globalQueued: Number(values[2] ?? 0),
    globalBytes: Number(values[3] ?? 0),
    globalOutstanding: Number(values[4] ?? 0),
  };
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
  if (value === 3) return 'subject_queue';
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
  globalOutstanding: number,
  resetsAt: string,
  rateLimits: DownloadRateLimits,
): DownloadQuota {
  return {
    availability: 'available',
    dailyRemaining: Math.max(0, rateLimits.dailyLimit - daily),
    globalBytesRemaining: Math.max(0, DOWNLOAD_GLOBAL_DAILY_BYTES_LIMIT - globalBytes),
    globalQueueRemaining: Math.max(
      0,
      Math.min(
        DOWNLOAD_GLOBAL_QUEUE_LIMIT - globalQueued,
        DOWNLOAD_GLOBAL_QUEUE_LIMIT + 1 - globalOutstanding,
      ),
    ),
    minuteRemaining: Math.max(0, rateLimits.minuteLimit - minute),
    resetsAt,
    storageBytesRemaining: DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES,
  };
}

function resolveRateLimits(
  options: DownloadAccountingOptions,
  usageSubject: string,
): DownloadRateLimits {
  return (
    options.resolveRateLimits?.(usageSubject) ?? {
      dailyLimit: DOWNLOAD_DAILY_LIMIT,
      minuteLimit: DOWNLOAD_MINUTE_LIMIT,
    }
  );
}

function retryAfter(limit: AdmissionFailure, window: QuotaWindow, now: number): number {
  if (limit === 'minute') return Math.ceil(((window.minute + 1) * MINUTE_MS - now) / 1_000);
  if (limit === 'daily' || limit === 'global_bytes') {
    return Math.ceil((window.resetsAtMs - now) / 1_000);
  }
  if (limit === 'disk_pressure' || limit === 'storage_capacity') return 30;
  return DOWNLOAD_QUEUE_RETRY_SECONDS;
}
