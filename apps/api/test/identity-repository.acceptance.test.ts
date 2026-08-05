import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueAccessKey } from '../src/identity/access-key.js';
import { asMemberId, asSessionIdDigest, type Member } from '../src/identity/model.js';
import { RedisIdentityRepository } from '../src/identity/redis-repository.js';
import { createRedisSessionAttemptLimiter } from '../src/identity/session-attempt-limiter.js';

const execFileAsync = promisify(execFile);
const containerName = `ifnet-identity-${randomUUID()}`;
let redis: Redis;

const MEMBER_ONE = asMemberId('member-1');
const MEMBER_SHORT = asMemberId('member-short');
const SESSION_DIGEST_ONE = asSessionIdDigest('session-digest-1');
const SESSION_FIRST = asSessionIdDigest('session-first');
const SESSION_SECOND = asSessionIdDigest('session-second');
const SESSION_SHORT = asSessionIdDigest('session-short');
const SESSION_DIGEST_TWO = asSessionIdDigest('session-digest-2');
const SESSION_DIGEST_THREE = asSessionIdDigest('session-digest-3');

describe('Redis identity repository', () => {
  beforeAll(async () => {
    await execFileAsync('docker', [
      'run',
      '--detach',
      '--rm',
      '--name',
      containerName,
      '--publish',
      '127.0.0.1::6379',
      'redis:7.4-alpine',
    ]);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const { stdout } = await execFileAsync('docker', ['port', containerName, '6379/tcp']);
        const port = stdout.trim().match(/127\.0\.0\.1:(\d+)/)?.[1];
        if (port) {
          redis = new Redis(`redis://127.0.0.1:${port}`, { maxRetriesPerRequest: 1 });
          if ((await redis.ping()) === 'PONG') return;
        }
      } catch {
        await redis?.quit().catch(() => undefined);
      }
      await delay(25);
    }
    throw new Error('Timed out waiting for Redis');
  });

  afterAll(async () => {
    await redis?.quit();
    await execFileAsync('docker', ['rm', '--force', containerName]).catch(() => undefined);
  });

  it('atomically creates an invited member with the first device credential', async () => {
    const prefix = `identity:test:${randomUUID()}`;
    const repository = new RedisIdentityRepository(redis, prefix);
    const member: Member = {
      createdAt: 100,
      displayName: '受邀成员',
      id: MEMBER_ONE,
      quotaProfileId: 'member',
      status: 'active',
      updatedAt: 100,
    };
    const first = issueAccessKey();
    const firstCredential = {
      createdAt: 100,
      id: first.credentialId,
      label: 'Mac mini',
      memberId: MEMBER_ONE,
      secretDigest: first.secretDigest,
      status: 'active' as const,
    };

    await expect(repository.createMemberWithCredential(member, firstCredential)).resolves.toBe(
      true,
    );
    await expect(repository.getMember(MEMBER_ONE)).resolves.toEqual(member);
    await expect(repository.getCredential(first.credentialId)).resolves.toEqual(firstCredential);

    const second = issueAccessKey();
    await expect(
      repository.createMemberWithCredential(member, {
        ...firstCredential,
        id: second.credentialId,
        secretDigest: second.secretDigest,
      }),
    ).resolves.toBe(false);
    await expect(repository.getCredential(second.credentialId)).resolves.toBeUndefined();
    await expect(repository.listCredentials(MEMBER_ONE)).resolves.toHaveLength(1);

    const collidingMember: Member = { ...member, id: MEMBER_SHORT };
    await expect(
      repository.createMemberWithCredential(collidingMember, {
        ...firstCredential,
        memberId: MEMBER_SHORT,
      }),
    ).resolves.toBe(false);
    await expect(repository.getMember(MEMBER_SHORT)).resolves.toBeUndefined();
  });

  it('persists members and credentials with their lookup indexes', async () => {
    const prefix = `identity:test:${randomUUID()}`;
    const repository = new RedisIdentityRepository(redis, prefix);
    const issued = issueAccessKey();
    await repository.putMember({
      createdAt: 100,
      displayName: '成员一',
      id: MEMBER_ONE,
      quotaProfileId: 'member',
      status: 'active',
      updatedAt: 100,
    });
    await repository.putCredential({
      createdAt: 100,
      id: issued.credentialId,
      label: 'Mac mini',
      memberId: MEMBER_ONE,
      secretDigest: issued.secretDigest,
      status: 'active',
    });

    await expect(repository.getMember(MEMBER_ONE)).resolves.toMatchObject({
      displayName: '成员一',
      quotaProfileId: 'member',
    });
    await expect(repository.getCredential(issued.credentialId)).resolves.toMatchObject({
      label: 'Mac mini',
      memberId: 'member-1',
    });
    await expect(redis.smembers(`${prefix}:members`)).resolves.toEqual(['member-1']);
    await expect(redis.smembers(`${prefix}:member-credentials:member-1`)).resolves.toEqual([
      issued.credentialId,
    ]);
  });

  it('creates a session atomically with TTL and both revocation indexes', async () => {
    const prefix = `identity:test:${randomUUID()}`;
    const repository = new RedisIdentityRepository(redis, prefix);
    const issued = issueAccessKey();
    await repository.putMember({
      createdAt: 100,
      displayName: '成员一',
      id: MEMBER_ONE,
      quotaProfileId: 'member',
      status: 'active',
      updatedAt: 100,
    });
    await repository.putCredential({
      createdAt: 100,
      id: issued.credentialId,
      label: 'iPhone',
      memberId: MEMBER_ONE,
      secretDigest: issued.secretDigest,
      status: 'active',
    });
    const createdAt = Date.now();
    const session = {
      createdAt,
      credentialId: issued.credentialId,
      expiresAt: createdAt + 60_000,
      idDigest: SESSION_DIGEST_ONE,
      memberId: MEMBER_ONE,
    };

    await expect(repository.createSession(session, createdAt)).resolves.toBe(true);
    await expect(repository.getSession(session.idDigest)).resolves.toEqual(session);
    expect(await redis.pttl(`${prefix}:session:${session.idDigest}`)).toBeGreaterThan(55_000);
    expect(await redis.pttl(`${prefix}:member-sessions:member-1`)).toBeGreaterThan(55_000);
    expect(
      await redis.pttl(`${prefix}:credential-sessions:${issued.credentialId}`),
    ).toBeGreaterThan(55_000);
    await expect(
      redis.zscore(`${prefix}:member-sessions:member-1`, session.idDigest),
    ).resolves.toBe(String(session.expiresAt));
    await expect(
      redis.zscore(`${prefix}:credential-sessions:${issued.credentialId}`, session.idDigest),
    ).resolves.toBe(String(session.expiresAt));
    await expect(repository.getCredential(issued.credentialId)).resolves.toMatchObject({
      lastUsedAt: createdAt,
    });

    await repository.deleteSession(session.idDigest);
    await expect(repository.getSession(session.idDigest)).resolves.toBeUndefined();
    await expect(
      redis.zscore(`${prefix}:member-sessions:member-1`, session.idDigest),
    ).resolves.toBeNull();
    await expect(
      redis.zscore(`${prefix}:credential-sessions:${issued.credentialId}`, session.idDigest),
    ).resolves.toBeNull();
  });

  it('atomically revokes credentials and suspends members with their indexed sessions', async () => {
    const prefix = `identity:test:${randomUUID()}`;
    const repository = new RedisIdentityRepository(redis, prefix);
    const first = issueAccessKey();
    const second = issueAccessKey();
    const createdAt = Date.now();
    await repository.putMember({
      createdAt,
      displayName: '成员一',
      id: MEMBER_ONE,
      quotaProfileId: 'member',
      status: 'active',
      updatedAt: createdAt,
    });
    for (const [issued, label] of [
      [first, 'Mac mini'],
      [second, 'iPhone'],
    ] as const) {
      await repository.putCredential({
        createdAt,
        id: issued.credentialId,
        label,
        memberId: MEMBER_ONE,
        secretDigest: issued.secretDigest,
        status: 'active',
      });
    }
    await repository.createSession(
      {
        createdAt,
        credentialId: first.credentialId,
        expiresAt: createdAt + 60_000,
        idDigest: SESSION_FIRST,
        memberId: MEMBER_ONE,
      },
      createdAt,
    );
    await repository.createSession(
      {
        createdAt,
        credentialId: second.credentialId,
        expiresAt: createdAt + 60_000,
        idDigest: SESSION_SECOND,
        memberId: MEMBER_ONE,
      },
      createdAt,
    );

    await expect(
      repository.revokeCredential(first.credentialId, createdAt + 1),
    ).resolves.toMatchObject({
      credential: { id: first.credentialId, status: 'revoked' },
      deletedSessions: 1,
    });
    await expect(repository.getSession(SESSION_FIRST)).resolves.toBeUndefined();
    await expect(repository.getSession(SESSION_SECOND)).resolves.toBeDefined();
    await expect(
      repository.updateMemberStatus(MEMBER_ONE, 'suspended', createdAt + 2),
    ).resolves.toMatchObject({
      deletedSessions: 1,
      member: { id: 'member-1', status: 'suspended', updatedAt: createdAt + 2 },
    });
    await expect(repository.getSession(SESSION_SECOND)).resolves.toBeUndefined();
  });

  it('expires member and credential indexes with their latest session', async () => {
    const prefix = `identity:test:${randomUUID()}`;
    const repository = new RedisIdentityRepository(redis, prefix);
    const issued = issueAccessKey();
    const createdAt = Date.now();
    await repository.putMember({
      createdAt,
      displayName: '短会话成员',
      id: MEMBER_SHORT,
      quotaProfileId: 'member',
      status: 'active',
      updatedAt: createdAt,
    });
    await repository.putCredential({
      createdAt,
      id: issued.credentialId,
      label: '临时设备',
      memberId: MEMBER_SHORT,
      secretDigest: issued.secretDigest,
      status: 'active',
    });
    await repository.createSession(
      {
        createdAt,
        credentialId: issued.credentialId,
        expiresAt: createdAt + 250,
        idDigest: SESSION_SHORT,
        memberId: MEMBER_SHORT,
      },
      createdAt,
    );

    expect(await redis.exists(`${prefix}:member-sessions:member-short`)).toBe(1);
    expect(await redis.exists(`${prefix}:credential-sessions:${issued.credentialId}`)).toBe(1);
    await delay(350);
    expect(await redis.exists(`${prefix}:session:session-short`)).toBe(0);
    expect(await redis.exists(`${prefix}:member-sessions:member-short`)).toBe(0);
    expect(await redis.exists(`${prefix}:credential-sessions:${issued.credentialId}`)).toBe(0);
  });

  it('refuses session creation after a member or credential changes state', async () => {
    const prefix = `identity:test:${randomUUID()}`;
    const repository = new RedisIdentityRepository(redis, prefix);
    const issued = issueAccessKey();
    const member: Member = {
      createdAt: 100,
      displayName: '成员一',
      id: MEMBER_ONE,
      quotaProfileId: 'member',
      status: 'active' as const,
      updatedAt: 100,
    };
    const credential = {
      createdAt: 100,
      id: issued.credentialId,
      label: 'Mac mini',
      memberId: member.id,
      secretDigest: issued.secretDigest,
      status: 'active' as const,
    };
    await repository.putMember(member);
    await repository.putCredential(credential);
    await repository.putMember({ ...member, status: 'suspended', updatedAt: 200 });

    await expect(
      repository.createSession(
        {
          createdAt: 200,
          credentialId: credential.id,
          expiresAt: 300,
          idDigest: SESSION_DIGEST_TWO,
          memberId: member.id,
        },
        200,
      ),
    ).resolves.toBe(false);

    await repository.putMember({ ...member, updatedAt: 300 });
    await repository.putCredential({ ...credential, revokedAt: 300, status: 'revoked' });
    await expect(
      repository.createSession(
        {
          createdAt: 300,
          credentialId: credential.id,
          expiresAt: 400,
          idDigest: SESSION_DIGEST_THREE,
          memberId: member.id,
        },
        300,
      ),
    ).resolves.toBe(false);
  });

  it('atomically limits session attempts by normalized source and globally', async () => {
    const limiter = createRedisSessionAttemptLimiter(
      redis,
      `identity:test:${randomUUID()}:session-attempts`,
      { globalLimit: 3, perIpLimit: 2 },
    );
    const now = Date.UTC(2026, 7, 4, 8);

    await expect(limiter.consume('203.0.113.8', now)).resolves.toEqual({ allowed: true });
    await expect(limiter.consume('203.0.113.8', now)).resolves.toEqual({ allowed: true });
    await expect(limiter.consume('::ffff:203.0.113.8', now)).resolves.toEqual({
      allowed: false,
      limit: 'source',
      retryAfterSeconds: 60,
    });
    await expect(limiter.consume('203.0.113.9', now)).resolves.toEqual({ allowed: true });
    await expect(limiter.consume('203.0.113.10', now)).resolves.toEqual({
      allowed: false,
      limit: 'global',
      retryAfterSeconds: 60,
    });
    await expect(limiter.consume('203.0.113.8', now + 60_000)).resolves.toEqual({
      allowed: true,
    });
  });
});
