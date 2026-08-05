import { describe, expect, it, vi } from 'vitest';

import { issueAccessKey, parseAccessKey } from '../src/identity/access-key.js';
import {
  createIdentityModule,
  createVisitorIdentity,
  InvalidCredentialError,
  MEMBER_SESSION_COOKIE,
  MEMBER_SESSION_TTL_SECONDS,
} from '../src/identity/identity-module.js';
import { MemoryIdentityRepository } from '../src/identity/memory-repository.js';
import {
  asMemberId,
  type AccessKeyCredential,
  type Member,
  type MemberId,
} from '../src/identity/model.js';

const now = Date.UTC(2026, 7, 4, 8);

describe('identity module', () => {
  it('issues an access key whose persisted form contains only its digest', () => {
    const issued = issueAccessKey((size) => Buffer.alloc(size, 0xff));

    expect(issued.accessKey).toMatch(/^wbk_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/);
    expect(issued.accessKey).toContain('_');
    expect(parseAccessKey(issued.accessKey)).toMatchObject({
      credentialId: issued.credentialId,
      secret: expect.stringContaining('_'),
    });
    expect(issued.secretDigest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.secretDigest).not.toBe(issued.accessKey.split('_').at(-1));
  });

  it('creates a secure session and resolves one stable member across IP changes', async () => {
    const repository = new MemoryIdentityRepository();
    const first = await addCredential(repository, 'member-1', 'Mac mini', 1);
    const second = await addCredential(repository, 'member-1', 'iPhone', 2);
    const identity = createIdentityModule(repository, {
      generateRandomBytes: deterministicRandom(20),
    });

    const created = await identity.createSession({
      accessKey: first.accessKey,
      clientIp: '::ffff:203.0.113.8',
      now,
    });
    expect(created.identity).toMatchObject({
      clientIp: '203.0.113.8',
      kind: 'member',
      memberId: 'member-1',
      quotaProfileId: 'member',
      taskOwner: 'member:member-1',
      usageSubject: 'member:member-1',
    });
    expect(created.setCookie).toContain(`${MEMBER_SESSION_COOKIE}=`);
    expect(created.setCookie).toContain('HttpOnly; Secure; SameSite=Strict; Path=/');
    expect(created.setCookie).toContain(`Max-Age=${MEMBER_SESSION_TTL_SECONDS}`);

    const cookieHeader = created.setCookie.split(';')[0];
    await expect(
      identity.resolveRequest({ clientIp: '198.51.100.42', cookieHeader, now: now + 1 }),
    ).resolves.toMatchObject({
      clientIp: '198.51.100.42',
      memberId: 'member-1',
      usageSubject: 'member:member-1',
    });

    const secondSession = await identity.createSession({
      accessKey: second.accessKey,
      clientIp: '192.0.2.10',
      now: now + 2,
    });
    expect(secondSession.identity.usageSubject).toBe(created.identity.usageSubject);
    expect(secondSession.setCookie).not.toBe(created.setCookie);
  });

  it('uses one generic failure for malformed, unknown, revoked, and suspended credentials', async () => {
    const repository = new MemoryIdentityRepository();
    const issued = await addCredential(repository, 'member-1', 'Mac mini', 3);
    const identity = createIdentityModule(repository);
    const getCredential = vi.spyOn(repository, 'getCredential');
    const getMember = vi.spyOn(repository, 'getMember');
    const authenticate = (accessKey: string) =>
      identity.createSession({ accessKey, clientIp: '203.0.113.8', now });
    const rejectWithUniformLookups = async (accessKey: string) => {
      getCredential.mockClear();
      getMember.mockClear();
      await expect(authenticate(accessKey)).rejects.toBeInstanceOf(InvalidCredentialError);
      expect(getCredential).toHaveBeenCalledOnce();
      expect(getMember).toHaveBeenCalledOnce();
    };

    await rejectWithUniformLookups('not-a-key');
    const unknown = issueAccessKey(deterministicRandom(4));
    await rejectWithUniformLookups(unknown.accessKey);

    const credential = await repository.getCredential(issued.credentialId);
    if (!credential) throw new Error('Expected credential');
    await repository.putCredential({ ...credential, status: 'revoked', revokedAt: now });
    await rejectWithUniformLookups(issued.accessKey);

    await repository.putCredential({ ...credential, status: 'active' });
    const member = await repository.getMember(asMemberId('member-1'));
    if (!member) throw new Error('Expected member');
    await repository.putMember({ ...member, status: 'suspended', updatedAt: now });
    await rejectWithUniformLookups(issued.accessKey);
  });

  it('derives stable visitor subjects without embedding the normalized IP address', () => {
    const first = createVisitorIdentity('2001:0db8:0:0:0:0:0:8', 'visitor-secret');
    const second = createVisitorIdentity('2001:db8::8', 'visitor-secret');

    expect(first.clientIp).toBe('2001:db8::8');
    expect(first.usageSubject).toBe(second.usageSubject);
    expect(first.taskOwner).toBe(first.usageSubject);
    expect(first.usageSubject).toMatch(/^visitor:[A-Za-z0-9_-]{43}$/);
    expect(first.usageSubject).not.toContain(first.clientIp);
  });

  it('invalidates existing sessions when their member or credential is revoked', async () => {
    const repository = new MemoryIdentityRepository();
    const first = await addCredential(repository, 'member-1', 'Mac mini', 5);
    const second = await addCredential(repository, 'member-1', 'iPhone', 6);
    const identity = createIdentityModule(repository, {
      generateRandomBytes: deterministicRandom(30),
    });
    const firstSession = await identity.createSession({
      accessKey: first.accessKey,
      clientIp: '203.0.113.8',
      now,
    });
    const secondSession = await identity.createSession({
      accessKey: second.accessKey,
      clientIp: '203.0.113.9',
      now,
    });
    const firstCookie = firstSession.setCookie.split(';')[0];
    const secondCookie = secondSession.setCookie.split(';')[0];

    const firstCredential = await repository.getCredential(first.credentialId);
    if (!firstCredential) throw new Error('Expected credential');
    await repository.putCredential({
      ...firstCredential,
      revokedAt: now + 1,
      status: 'revoked',
    });
    await expect(
      identity.resolveRequest({ clientIp: '203.0.113.8', cookieHeader: firstCookie, now: now + 1 }),
    ).resolves.toMatchObject({ kind: 'visitor' });
    await expect(
      identity.resolveRequest({
        clientIp: '203.0.113.9',
        cookieHeader: secondCookie,
        now: now + 1,
      }),
    ).resolves.toMatchObject({ kind: 'member', memberId: 'member-1' });

    const member = await repository.getMember(asMemberId('member-1'));
    if (!member) throw new Error('Expected member');
    await repository.putMember({ ...member, status: 'suspended', updatedAt: now + 2 });
    await expect(
      identity.resolveRequest({
        clientIp: '203.0.113.9',
        cookieHeader: secondCookie,
        now: now + 2,
      }),
    ).resolves.toMatchObject({ kind: 'visitor' });
  });

  it('expires and explicitly revokes sessions while preserving visitor identity', async () => {
    const repository = new MemoryIdentityRepository();
    const issued = await addCredential(repository, 'member-1', 'Mac mini', 7);
    const identity = createIdentityModule(repository, {
      generateRandomBytes: deterministicRandom(40),
    });
    const created = await identity.createSession({
      accessKey: issued.accessKey,
      clientIp: '203.0.113.8',
      now,
    });
    const cookieHeader = created.setCookie.split(';')[0];
    const expectedVisitor = createVisitorIdentity('2001:db8::8');

    await expect(
      identity.resolveRequest({
        clientIp: '2001:0db8:0:0:0:0:0:8',
        cookieHeader,
        now: now + MEMBER_SESSION_TTL_SECONDS * 1_000,
      }),
    ).resolves.toMatchObject({
      clientIp: '2001:db8::8',
      kind: 'visitor',
      usageSubject: expectedVisitor.usageSubject,
    });

    const recreated = await identity.createSession({
      accessKey: issued.accessKey,
      clientIp: '203.0.113.8',
      now: now + 1,
    });
    const recreatedCookie = recreated.setCookie.split(';')[0];
    const revoked = await identity.revokeSession({ cookieHeader: recreatedCookie });
    expect(revoked.setCookie).toContain(`${MEMBER_SESSION_COOKIE}=;`);
    expect(revoked.setCookie).toContain('Max-Age=0');
    await expect(
      identity.resolveRequest({
        clientIp: '203.0.113.8',
        cookieHeader: recreatedCookie,
        now: now + 2,
      }),
    ).resolves.toMatchObject({ kind: 'visitor' });
  });
});

async function addCredential(
  repository: MemoryIdentityRepository,
  memberIdValue: string,
  label: string,
  seed: number,
) {
  const memberId: MemberId = asMemberId(memberIdValue);
  const member: Member = {
    createdAt: now,
    displayName: '测试成员',
    id: memberId,
    quotaProfileId: 'member',
    status: 'active',
    updatedAt: now,
  };
  await repository.putMember(member);
  const issued = issueAccessKey(deterministicRandom(seed));
  const credential: AccessKeyCredential = {
    createdAt: now,
    id: issued.credentialId,
    label,
    memberId,
    secretDigest: issued.secretDigest,
    status: 'active',
  };
  await repository.putCredential(credential);
  return issued;
}

function deterministicRandom(seed: number): (size: number) => Buffer {
  let offset = seed;
  return (size) => {
    const value = Buffer.alloc(size);
    for (let index = 0; index < size; index += 1) {
      value[index] = (offset + index) % 256;
    }
    offset += size;
    return value;
  };
}
