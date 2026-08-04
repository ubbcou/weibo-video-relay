import type { Redis } from 'ioredis';

import type { AccessKeyCredential, Member, MemberSession } from './model.js';
import type { IdentityRepository } from './repository.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CREATE_SESSION_SCRIPT = `
if redis.call('HGET', KEYS[1], 'status') ~= 'active' then
  return 0
end
if redis.call('HGET', KEYS[1], 'memberId') ~= ARGV[1] then
  return 0
end
if redis.call('HGET', KEYS[2], 'status') ~= 'active' then
  return 0
end
redis.call('HSET', KEYS[3],
  'createdAt', ARGV[2],
  'credentialId', ARGV[3],
  'expiresAt', ARGV[4],
  'idDigest', ARGV[5],
  'memberId', ARGV[1])
redis.call('PEXPIRE', KEYS[3], ARGV[6])
redis.call('ZADD', KEYS[4], ARGV[4], ARGV[5])
redis.call('ZADD', KEYS[5], ARGV[4], ARGV[5])
redis.call('HSET', KEYS[1], 'lastUsedAt', ARGV[7])
return 1
`;

const DELETE_SESSION_SCRIPT = `
local memberId = redis.call('HGET', KEYS[1], 'memberId')
local credentialId = redis.call('HGET', KEYS[1], 'credentialId')
redis.call('DEL', KEYS[1])
if memberId then
  redis.call('ZREM', KEYS[2] .. memberId, ARGV[1])
end
if credentialId then
  redis.call('ZREM', KEYS[3] .. credentialId, ARGV[1])
end
return 1
`;

const DELETE_MEMBER_SESSIONS_SCRIPT = `
local sessionIds = redis.call('ZRANGE', KEYS[1], 0, -1)
local deleted = 0
for _, sessionId in ipairs(sessionIds) do
  local sessionKey = ARGV[1] .. sessionId
  local credentialId = redis.call('HGET', sessionKey, 'credentialId')
  if redis.call('DEL', sessionKey) == 1 then
    deleted = deleted + 1
  end
  if credentialId then
    redis.call('ZREM', ARGV[2] .. credentialId, sessionId)
  end
end
redis.call('DEL', KEYS[1])
return deleted
`;

const DELETE_CREDENTIAL_SESSIONS_SCRIPT = `
local sessionIds = redis.call('ZRANGE', KEYS[1], 0, -1)
local deleted = 0
for _, sessionId in ipairs(sessionIds) do
  local sessionKey = ARGV[1] .. sessionId
  local memberId = redis.call('HGET', sessionKey, 'memberId')
  if redis.call('DEL', sessionKey) == 1 then
    deleted = deleted + 1
  end
  if memberId then
    redis.call('ZREM', ARGV[2] .. memberId, sessionId)
  end
end
redis.call('DEL', KEYS[1])
return deleted
`;

export class RedisIdentityRepository implements IdentityRepository {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'identity:v1',
  ) {}

  async createSession(session: MemberSession, credentialLastUsedAt: number): Promise<boolean> {
    requireSafeId('member ID', session.memberId);
    requireSafeId('credential ID', session.credentialId);
    requireSafeId('session digest', session.idDigest);
    const ttlMs = session.expiresAt - credentialLastUsedAt;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new Error('Session expiry must be later than creation');
    }
    const result = await this.redis.eval(
      CREATE_SESSION_SCRIPT,
      5,
      this.credentialKey(session.credentialId),
      this.memberKey(session.memberId),
      this.sessionKey(session.idDigest),
      this.memberSessionsKey(session.memberId),
      this.credentialSessionsKey(session.credentialId),
      session.memberId,
      session.createdAt,
      session.credentialId,
      session.expiresAt,
      session.idDigest,
      ttlMs,
      credentialLastUsedAt,
    );
    return result === 1;
  }

  async deleteSession(idDigest: string): Promise<void> {
    requireSafeId('session digest', idDigest);
    await this.redis.eval(
      DELETE_SESSION_SCRIPT,
      3,
      this.sessionKey(idDigest),
      `${this.prefix}:member-sessions:`,
      `${this.prefix}:credential-sessions:`,
      idDigest,
    );
  }

  async deleteSessionsForCredential(credentialId: string): Promise<number> {
    requireSafeId('credential ID', credentialId);
    const result = await this.redis.eval(
      DELETE_CREDENTIAL_SESSIONS_SCRIPT,
      1,
      this.credentialSessionsKey(credentialId),
      `${this.prefix}:session:`,
      `${this.prefix}:member-sessions:`,
    );
    return readRedisCount(result);
  }

  async deleteSessionsForMember(memberId: string): Promise<number> {
    requireSafeId('member ID', memberId);
    const result = await this.redis.eval(
      DELETE_MEMBER_SESSIONS_SCRIPT,
      1,
      this.memberSessionsKey(memberId),
      `${this.prefix}:session:`,
      `${this.prefix}:credential-sessions:`,
    );
    return readRedisCount(result);
  }

  async getCredential(id: string): Promise<AccessKeyCredential | undefined> {
    requireSafeId('credential ID', id);
    const record = await this.redis.hgetall(this.credentialKey(id));
    if (Object.keys(record).length === 0) return undefined;
    return decodeCredential(record);
  }

  async getMember(id: string): Promise<Member | undefined> {
    requireSafeId('member ID', id);
    const record = await this.redis.hgetall(this.memberKey(id));
    if (Object.keys(record).length === 0) return undefined;
    return decodeMember(record);
  }

  async getSession(idDigest: string): Promise<MemberSession | undefined> {
    requireSafeId('session digest', idDigest);
    const record = await this.redis.hgetall(this.sessionKey(idDigest));
    if (Object.keys(record).length === 0) return undefined;
    return decodeSession(record);
  }

  async listCredentials(memberId: string): Promise<AccessKeyCredential[]> {
    requireSafeId('member ID', memberId);
    const ids = await this.redis.smembers(this.memberCredentialsKey(memberId));
    const credentials = await Promise.all(ids.map((id) => this.getCredential(id)));
    return credentials
      .filter((credential): credential is AccessKeyCredential => credential !== undefined)
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  }

  async listMembers(): Promise<Member[]> {
    const ids = await this.redis.smembers(`${this.prefix}:members`);
    const members = await Promise.all(ids.map((id) => this.getMember(id)));
    return members
      .filter((member): member is Member => member !== undefined)
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  }

  async putCredential(credential: AccessKeyCredential): Promise<void> {
    requireSafeId('credential ID', credential.id);
    requireSafeId('member ID', credential.memberId);
    const transaction = this.redis.multi();
    transaction.del(this.credentialKey(credential.id));
    transaction.hset(this.credentialKey(credential.id), encodeCredential(credential));
    transaction.sadd(this.memberCredentialsKey(credential.memberId), credential.id);
    assertTransaction(await transaction.exec());
  }

  async putMember(member: Member): Promise<void> {
    requireSafeId('member ID', member.id);
    const transaction = this.redis.multi();
    transaction.del(this.memberKey(member.id));
    transaction.hset(this.memberKey(member.id), encodeMember(member));
    transaction.sadd(`${this.prefix}:members`, member.id);
    assertTransaction(await transaction.exec());
  }

  private credentialKey(id: string): string {
    return `${this.prefix}:credential:${id}`;
  }

  private credentialSessionsKey(id: string): string {
    return `${this.prefix}:credential-sessions:${id}`;
  }

  private memberCredentialsKey(id: string): string {
    return `${this.prefix}:member-credentials:${id}`;
  }

  private memberKey(id: string): string {
    return `${this.prefix}:member:${id}`;
  }

  private memberSessionsKey(id: string): string {
    return `${this.prefix}:member-sessions:${id}`;
  }

  private sessionKey(idDigest: string): string {
    return `${this.prefix}:session:${idDigest}`;
  }
}

function encodeMember(member: Member): Record<string, string> {
  return {
    createdAt: String(member.createdAt),
    displayName: member.displayName,
    id: member.id,
    quotaProfileId: member.quotaProfileId,
    status: member.status,
    updatedAt: String(member.updatedAt),
  };
}

function decodeMember(record: Record<string, string>): Member {
  const status = record.status;
  if (status !== 'active' && status !== 'suspended') throw corrupt('member status');
  return {
    createdAt: readTimestamp(record, 'createdAt'),
    displayName: readString(record, 'displayName'),
    id: readSafeId(record, 'id'),
    quotaProfileId: readString(record, 'quotaProfileId'),
    status,
    updatedAt: readTimestamp(record, 'updatedAt'),
  };
}

function encodeCredential(credential: AccessKeyCredential): Record<string, string> {
  return {
    createdAt: String(credential.createdAt),
    id: credential.id,
    label: credential.label,
    ...(credential.lastUsedAt === undefined ? {} : { lastUsedAt: String(credential.lastUsedAt) }),
    memberId: credential.memberId,
    ...(credential.revokedAt === undefined ? {} : { revokedAt: String(credential.revokedAt) }),
    secretDigest: credential.secretDigest,
    status: credential.status,
  };
}

function decodeCredential(record: Record<string, string>): AccessKeyCredential {
  const status = record.status;
  if (status !== 'active' && status !== 'revoked') throw corrupt('credential status');
  return {
    createdAt: readTimestamp(record, 'createdAt'),
    id: readSafeId(record, 'id'),
    label: readString(record, 'label'),
    ...(record.lastUsedAt === undefined ? {} : { lastUsedAt: readTimestamp(record, 'lastUsedAt') }),
    memberId: readSafeId(record, 'memberId'),
    ...(record.revokedAt === undefined ? {} : { revokedAt: readTimestamp(record, 'revokedAt') }),
    secretDigest: readString(record, 'secretDigest'),
    status,
  };
}

function decodeSession(record: Record<string, string>): MemberSession {
  return {
    createdAt: readTimestamp(record, 'createdAt'),
    credentialId: readSafeId(record, 'credentialId'),
    expiresAt: readTimestamp(record, 'expiresAt'),
    idDigest: readSafeId(record, 'idDigest'),
    memberId: readSafeId(record, 'memberId'),
  };
}

function readSafeId(record: Record<string, string>, field: string): string {
  const value = readString(record, field);
  requireSafeId(field, value);
  return value;
}

function readString(record: Record<string, string>, field: string): string {
  const value = record[field];
  if (value === undefined || value === '') throw corrupt(field);
  return value;
}

function readTimestamp(record: Record<string, string>, field: string): number {
  const value = Number(readString(record, field));
  if (!Number.isSafeInteger(value) || value < 0) throw corrupt(field);
  return value;
}

function requireSafeId(name: string, value: string): void {
  if (!SAFE_ID.test(value)) throw new Error(`Invalid ${name}`);
}

function corrupt(field: string): Error {
  return new Error(`Corrupt identity record: ${field}`);
}

function assertTransaction(result: Array<[error: Error | null, result: unknown]> | null): void {
  if (!result) throw new Error('Redis identity transaction was aborted');
  const failure = result.find(([error]) => error !== null)?.[0];
  if (failure) throw failure;
}

function readRedisCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Redis identity operation returned an invalid count');
  }
  return value;
}
