import { describe, expect, it, vi } from 'vitest';

import type { StructuredLogger } from '@ifnet/observability';

import { createIdentityAdministration } from '../src/identity/administration.js';
import { runIdentityCli } from '../src/identity/cli.js';
import { createIdentityModule } from '../src/identity/identity-module.js';
import { MemoryIdentityRepository } from '../src/identity/memory-repository.js';

const now = Date.UTC(2026, 7, 4, 8);

describe('identity administration', () => {
  it('manages independent device credentials and revokes only their sessions', async () => {
    const repository = new MemoryIdentityRepository();
    const auditEvents: unknown[] = [];
    const observability: StructuredLogger = {
      error: (event, fields) => auditEvents.push({ event, fields, level: 'error' }),
      info: (event, fields) => auditEvents.push({ event, fields, level: 'info' }),
      warn: (event, fields) => auditEvents.push({ event, fields, level: 'warn' }),
    };
    const administration = createIdentityAdministration(repository, {
      generateRandomBytes: deterministicRandom(1),
      observability,
    });
    const identity = createIdentityModule(repository, {
      generateRandomBytes: deterministicRandom(100),
    });
    const member = await administration.createMember({ displayName: '成员一', now });
    const mac = await administration.issueCredential({
      label: 'Mac mini',
      memberId: member.id,
      now: now + 1,
    });
    const phone = await administration.issueCredential({
      label: 'iPhone',
      memberId: member.id,
      now: now + 2,
    });
    const macSession = await identity.createSession({
      accessKey: mac.accessKey,
      clientIp: '203.0.113.8',
      now: now + 3,
    });
    const phoneSession = await identity.createSession({
      accessKey: phone.accessKey,
      clientIp: '203.0.113.9',
      now: now + 4,
    });

    await administration.revokeCredential(mac.credential.id, now + 5);
    await expect(
      identity.resolveRequest({
        clientIp: '203.0.113.8',
        cookieHeader: macSession.setCookie,
        now: now + 5,
      }),
    ).resolves.toMatchObject({ kind: 'visitor' });
    await expect(
      identity.resolveRequest({
        clientIp: '203.0.113.9',
        cookieHeader: phoneSession.setCookie,
        now: now + 5,
      }),
    ).resolves.toMatchObject({ kind: 'member', memberId: member.id });
    await expect(administration.listCredentials(member.id)).resolves.toMatchObject([
      { label: 'Mac mini', status: 'revoked' },
      { label: 'iPhone', status: 'active' },
    ]);
    const serializedAuditEvents = JSON.stringify(auditEvents);
    expect(serializedAuditEvents).not.toContain(mac.credential.id);
    expect(serializedAuditEvents).not.toContain(phone.credential.id);
  });

  it('suspends a member, revokes all sessions, and permits later activation', async () => {
    const repository = new MemoryIdentityRepository();
    const administration = createIdentityAdministration(repository, {
      generateRandomBytes: deterministicRandom(2),
    });
    const identity = createIdentityModule(repository, {
      generateRandomBytes: deterministicRandom(120),
    });
    const member = await administration.createMember({ displayName: '成员二', now });
    const issued = await administration.issueCredential({
      label: 'Browser',
      memberId: member.id,
      now,
    });
    const session = await identity.createSession({
      accessKey: issued.accessKey,
      clientIp: '203.0.113.10',
      now,
    });

    await administration.setMemberStatus(member.id, 'suspended', now + 1);
    await expect(
      identity.resolveRequest({
        clientIp: '203.0.113.10',
        cookieHeader: session.setCookie,
        now: now + 1,
      }),
    ).resolves.toMatchObject({ kind: 'visitor' });
    await expect(
      identity.createSession({
        accessKey: issued.accessKey,
        clientIp: '203.0.113.10',
        now: now + 1,
      }),
    ).rejects.toThrow('invalid credential');

    await administration.setMemberStatus(member.id, 'active', now + 2);
    await expect(
      identity.createSession({
        accessKey: issued.accessKey,
        clientIp: '203.0.113.10',
        now: now + 2,
      }),
    ).resolves.toMatchObject({ identity: { kind: 'member', memberId: member.id } });
  });

  it('invites a member with one CLI command and prints the first device key only once', async () => {
    const repository = new MemoryIdentityRepository();
    const administration = createIdentityAdministration(repository, {
      generateRandomBytes: deterministicRandom(3),
    });
    const stdout = vi.fn<(value: string) => void>();
    const stderr = vi.fn<(value: string) => void>();
    const run = (arguments_: string[]) =>
      runIdentityCli(arguments_, { administration, now: () => now, stderr, stdout });

    expect(await run(['member', 'invite', '--name', '成员三', '--device', 'Mac mini'])).toBe(0);
    const invitationOutput = stdout.mock.calls.at(-1)?.[0] ?? '';
    expect(invitationOutput).toContain('"accessKey": "wbk_');
    expect(invitationOutput).toContain('"displayName": "成员三"');
    expect(invitationOutput).toContain('"label": "Mac mini"');
    expect(invitationOutput).not.toContain('secretDigest');

    const member = (await administration.listMembers())[0];
    if (!member) throw new Error('Expected member');
    await expect(administration.listCredentials(member.id)).resolves.toMatchObject([
      { label: 'Mac mini', status: 'active' },
    ]);

    expect(await run(['credential', 'issue', member.id, '--label', 'iPhone'])).toBe(0);
    expect(stdout.mock.calls.at(-1)?.[0]).toContain('"accessKey":"wbk_');
    expect(stdout.mock.calls.at(-1)?.[0]).not.toContain('secretDigest');

    stdout.mockClear();
    expect(await run(['member', 'list'])).toBe(0);
    expect(stdout.mock.calls.at(-1)?.[0]).not.toContain('wbk_');
    expect(stdout.mock.calls.at(-1)?.[0]).not.toContain('secretDigest');
    expect(stderr).not.toHaveBeenCalled();
  });
});

function deterministicRandom(seed: number): (size: number) => Buffer {
  let offset = seed;
  return (size) => {
    const value = Buffer.alloc(size);
    for (let index = 0; index < size; index += 1) value[index] = (offset + index) % 256;
    offset += size;
    return value;
  };
}
