import type { Redis } from 'ioredis';

import {
  asCredentialId,
  asMemberId,
  asSessionIdDigest,
  compareIdentityRecords,
  type AccessKeyCredential,
  type CredentialId,
  type Member,
  type MemberId,
  type MemberSession,
  type MemberStatus,
  type SessionIdDigest,
} from './model.js';
import type {
  CredentialRevocationResult,
  IdentityRepository,
  MemberStatusUpdateResult,
} from './repository.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CREATE_MEMBER_WITH_CREDENTIAL_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
redis.call('HSET', KEYS[1],
  'createdAt', ARGV[1],
  'displayName', ARGV[2],
  'id', ARGV[3],
  'quotaProfileId', ARGV[4],
  'status', ARGV[5],
  'updatedAt', ARGV[6])
redis.call('SADD', KEYS[3], ARGV[3])
redis.call('HSET', KEYS[2],
  'createdAt', ARGV[7],
  'id', ARGV[8],
  'label', ARGV[9],
  'memberId', ARGV[10],
  'secretDigest', ARGV[11],
  'status', ARGV[12])
redis.call('SADD', KEYS[4], ARGV[8])
return 1
`;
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
redis.call('PEXPIREAT', KEYS[3], ARGV[4])
for index = 4, 5 do
  redis.call('ZREMRANGEBYSCORE', KEYS[index], '-inf', ARGV[6])
  redis.call('ZADD', KEYS[index], ARGV[4], ARGV[5])
  local latest = redis.call('ZRANGE', KEYS[index], -1, -1, 'WITHSCORES')
  if latest[2] then
    redis.call('PEXPIREAT', KEYS[index], latest[2])
  end
end
redis.call('HSET', KEYS[1], 'lastUsedAt', ARGV[6])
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

const DELETE_INDEXED_SESSIONS_LUA = `
local function deleteIndexedSessions(indexKey, sessionPrefix, relatedIndexPrefix, relatedField)
  local sessionIds = redis.call('ZRANGE', indexKey, 0, -1)
  local deleted = 0
  for _, sessionId in ipairs(sessionIds) do
    local sessionKey = sessionPrefix .. sessionId
    local relatedId = redis.call('HGET', sessionKey, relatedField)
    if redis.call('DEL', sessionKey) == 1 then
      deleted = deleted + 1
    end
    if relatedId then
      redis.call('ZREM', relatedIndexPrefix .. relatedId, sessionId)
    end
  end
  redis.call('DEL', indexKey)
  return deleted
end
`;

const DELETE_INDEXED_SESSIONS_SCRIPT = `${DELETE_INDEXED_SESSIONS_LUA}
return deleteIndexedSessions(KEYS[1], ARGV[1], ARGV[2], ARGV[3])
`;

const MUTATE_RECORD_AND_DELETE_SESSIONS_SCRIPT = `${DELETE_INDEXED_SESSIONS_LUA}
if redis.call('EXISTS', KEYS[1]) == 0 then
  return -1
end
local deleteSessions = false
if ARGV[1] == 'credential' then
  redis.call('HSET', KEYS[1], 'status', 'revoked')
  if not redis.call('HGET', KEYS[1], 'revokedAt') then
    redis.call('HSET', KEYS[1], 'revokedAt', ARGV[3])
  end
  deleteSessions = true
elseif ARGV[1] == 'member' then
  redis.call('HSET', KEYS[1], 'status', ARGV[2], 'updatedAt', ARGV[3])
  deleteSessions = ARGV[2] == 'suspended'
else
  return redis.error_reply('invalid identity mutation')
end
if not deleteSessions then
  return 0
end
return deleteIndexedSessions(KEYS[2], ARGV[4], ARGV[5], ARGV[6])
`;

export class RedisIdentityRepository implements IdentityRepository {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'identity:v1',
  ) {}

  async createMemberWithCredential(
    member: Member,
    credential: AccessKeyCredential,
  ): Promise<boolean> {
    requireSafeId('member ID', member.id);
    requireSafeId('credential ID', credential.id);
    requireSafeId('credential member ID', credential.memberId);
    if (credential.memberId !== member.id) {
      throw new Error('Credential member does not match invited member');
    }
    const result = await this.redis.eval(
      CREATE_MEMBER_WITH_CREDENTIAL_SCRIPT,
      4,
      this.memberKey(member.id),
      this.credentialKey(credential.id),
      `${this.prefix}:members`,
      this.memberCredentialsKey(member.id),
      member.createdAt,
      member.displayName,
      member.id,
      member.quotaProfileId,
      member.status,
      member.updatedAt,
      credential.createdAt,
      credential.id,
      credential.label,
      credential.memberId,
      credential.secretDigest,
      credential.status,
    );
    return result === 1;
  }

  async createSession(session: MemberSession, credentialLastUsedAt: number): Promise<boolean> {
    requireSafeId('member ID', session.memberId);
    requireSafeId('credential ID', session.credentialId);
    requireSafeId('session digest', session.idDigest);
    if (!Number.isSafeInteger(session.expiresAt) || session.expiresAt <= credentialLastUsedAt) {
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
      credentialLastUsedAt,
    );
    return result === 1;
  }

  async deleteSession(idDigest: SessionIdDigest): Promise<void> {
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

  async deleteSessionsForMember(memberId: MemberId): Promise<number> {
    requireSafeId('member ID', memberId);
    const result = await this.redis.eval(
      DELETE_INDEXED_SESSIONS_SCRIPT,
      1,
      this.memberSessionsKey(memberId),
      `${this.prefix}:session:`,
      `${this.prefix}:credential-sessions:`,
      'credentialId',
    );
    return readRedisCount(result);
  }

  async getCredential(id: CredentialId): Promise<AccessKeyCredential | undefined> {
    requireSafeId('credential ID', id);
    const record = await this.redis.hgetall(this.credentialKey(id));
    if (Object.keys(record).length === 0) return undefined;
    return decodeCredential(record);
  }

  async getMember(id: MemberId): Promise<Member | undefined> {
    requireSafeId('member ID', id);
    const record = await this.redis.hgetall(this.memberKey(id));
    if (Object.keys(record).length === 0) return undefined;
    return decodeMember(record);
  }

  async getSession(idDigest: SessionIdDigest): Promise<MemberSession | undefined> {
    requireSafeId('session digest', idDigest);
    const record = await this.redis.hgetall(this.sessionKey(idDigest));
    if (Object.keys(record).length === 0) return undefined;
    return decodeSession(record);
  }

  async listCredentials(memberId: MemberId): Promise<AccessKeyCredential[]> {
    requireSafeId('member ID', memberId);
    const ids = await this.redis.smembers(this.memberCredentialsKey(memberId));
    const credentials = await Promise.all(ids.map((id) => this.getCredential(asCredentialId(id))));
    return credentials
      .filter((credential): credential is AccessKeyCredential => credential !== undefined)
      .sort(compareIdentityRecords);
  }

  async listMembers(): Promise<Member[]> {
    const ids = await this.redis.smembers(`${this.prefix}:members`);
    const members = await Promise.all(ids.map((id) => this.getMember(asMemberId(id))));
    return members
      .filter((member): member is Member => member !== undefined)
      .sort(compareIdentityRecords);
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

  async revokeCredential(
    id: CredentialId,
    revokedAt: number,
  ): Promise<CredentialRevocationResult | undefined> {
    requireSafeId('credential ID', id);
    const result = await this.redis.eval(
      MUTATE_RECORD_AND_DELETE_SESSIONS_SCRIPT,
      2,
      this.credentialKey(id),
      this.credentialSessionsKey(id),
      'credential',
      '',
      revokedAt,
      `${this.prefix}:session:`,
      `${this.prefix}:member-sessions:`,
      'memberId',
    );
    const deletedSessions = readMutationCount(result);
    if (deletedSessions === undefined) return undefined;
    const credential = await this.getCredential(id);
    if (!credential) throw new Error('Credential disappeared after revocation');
    return { credential, deletedSessions };
  }

  async updateMemberStatus(
    id: MemberId,
    status: MemberStatus,
    updatedAt: number,
  ): Promise<MemberStatusUpdateResult | undefined> {
    requireSafeId('member ID', id);
    const result = await this.redis.eval(
      MUTATE_RECORD_AND_DELETE_SESSIONS_SCRIPT,
      2,
      this.memberKey(id),
      this.memberSessionsKey(id),
      'member',
      status,
      updatedAt,
      `${this.prefix}:session:`,
      `${this.prefix}:credential-sessions:`,
      'credentialId',
    );
    const deletedSessions = readMutationCount(result);
    if (deletedSessions === undefined) return undefined;
    const member = await this.getMember(id);
    if (!member) throw new Error('Member disappeared after status update');
    return { deletedSessions, member };
  }

  private credentialKey(id: CredentialId): string {
    return `${this.prefix}:credential:${id}`;
  }

  private credentialSessionsKey(id: CredentialId): string {
    return `${this.prefix}:credential-sessions:${id}`;
  }

  private memberCredentialsKey(id: MemberId): string {
    return `${this.prefix}:member-credentials:${id}`;
  }

  private memberKey(id: MemberId): string {
    return `${this.prefix}:member:${id}`;
  }

  private memberSessionsKey(id: MemberId): string {
    return `${this.prefix}:member-sessions:${id}`;
  }

  private sessionKey(idDigest: SessionIdDigest): string {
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
    id: asMemberId(readSafeId(record, 'id')),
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
    id: asCredentialId(readSafeId(record, 'id')),
    label: readString(record, 'label'),
    ...(record.lastUsedAt === undefined ? {} : { lastUsedAt: readTimestamp(record, 'lastUsedAt') }),
    memberId: asMemberId(readSafeId(record, 'memberId')),
    ...(record.revokedAt === undefined ? {} : { revokedAt: readTimestamp(record, 'revokedAt') }),
    secretDigest: readString(record, 'secretDigest'),
    status,
  };
}

function decodeSession(record: Record<string, string>): MemberSession {
  return {
    createdAt: readTimestamp(record, 'createdAt'),
    credentialId: asCredentialId(readSafeId(record, 'credentialId')),
    expiresAt: readTimestamp(record, 'expiresAt'),
    idDigest: asSessionIdDigest(readSafeId(record, 'idDigest')),
    memberId: asMemberId(readSafeId(record, 'memberId')),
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

function readMutationCount(value: unknown): number | undefined {
  if (value === -1) return undefined;
  return readRedisCount(value);
}
