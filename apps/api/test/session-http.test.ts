import { afterEach, describe, expect, it } from 'vitest';

import type { StructuredLogger } from '@ifnet/observability';

import { buildApp } from '../src/app.js';
import { createIdentityAdministration } from '../src/identity/administration.js';
import { createIdentityModule } from '../src/identity/identity-module.js';
import { MemoryIdentityRepository } from '../src/identity/memory-repository.js';
import { createMemorySessionAttemptLimiter } from '../src/identity/session-attempt-limiter.js';
import { createFailClosedExternalServices } from '../src/runtime/external-services.js';

const now = Date.UTC(2026, 7, 4, 8);
const apps: Array<ReturnType<typeof buildApp>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('member session HTTP API', () => {
  it('creates, resolves, and revokes a member session without exposing secrets', async () => {
    const context = await createTestContext();
    const created = await context.app.inject({
      headers: writeHeaders('203.0.113.8'),
      method: 'POST',
      payload: { accessKey: context.accessKey },
      url: '/api/sessions',
    });

    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({
      displayName: '成员一',
      kind: 'member',
      memberId: context.memberId,
      quotaProfileId: 'member',
    });
    expect(created.headers['cache-control']).toBe('no-store');
    const setCookie = requireSetCookie(created.headers['set-cookie']);
    expect(setCookie).toContain('__Host-wb_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=2592000');
    const cookie = setCookie.split(';', 1)[0] ?? '';

    const resolved = await context.app.inject({
      headers: { cookie, 'x-forwarded-for': '198.51.100.40' },
      method: 'GET',
      url: '/api/session',
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toEqual({
      displayName: '成员一',
      kind: 'member',
      memberId: context.memberId,
      quotaProfileId: 'member',
    });

    const revoked = await context.app.inject({
      headers: { ...writeHeaders('198.51.100.40'), cookie },
      method: 'DELETE',
      url: '/api/session',
    });
    expect(revoked.statusCode).toBe(204);
    expect(requireSetCookie(revoked.headers['set-cookie'])).toContain(
      '__Host-wb_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0',
    );

    const visitor = await context.app.inject({
      headers: { cookie, 'x-forwarded-for': '198.51.100.40' },
      method: 'GET',
      url: '/api/session',
    });
    expect(visitor.json()).toEqual({ kind: 'visitor' });

    const credential = await context.repository.getCredential(context.credentialId);
    const sessionSecret = cookie.split('=', 2)[1] ?? '';
    const observableOutput = JSON.stringify(context.logEvents) + created.body + resolved.body;
    expect(observableOutput).not.toContain(context.accessKey);
    expect(observableOutput).not.toContain(credential?.secretDigest);
    expect(observableOutput).not.toContain(sessionSecret);
  });

  it('returns the same invalid credential response for malformed, revoked, and suspended access', async () => {
    const context = await createTestContext();
    const revoked = await context.administration.issueCredential({
      label: '已撤销设备',
      memberId: context.memberId,
      now,
    });
    const suspended = await context.administration.issueCredential({
      label: '停用成员设备',
      memberId: context.memberId,
      now,
    });
    await context.administration.revokeCredential(revoked.credential.id, now);
    await context.administration.setMemberStatus(context.memberId, 'suspended', now);

    const responses = await Promise.all(
      ['not-an-access-key', revoked.accessKey, suspended.accessKey].map((accessKey, index) =>
        context.app.inject({
          headers: writeHeaders(`203.0.113.${20 + index}`),
          method: 'POST',
          payload: { accessKey },
          url: '/api/sessions',
        }),
      ),
    );

    for (const response of responses) {
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: { code: 'INVALID_CREDENTIAL', message: '访问密钥无效。' },
      });
    }
  });

  it('limits attempts per source and globally without invalidating an existing session', async () => {
    const context = await createTestContext({ globalLimit: 3, perIpLimit: 2 });
    const first = await context.app.inject({
      headers: writeHeaders('203.0.113.30'),
      method: 'POST',
      payload: { accessKey: context.accessKey },
      url: '/api/sessions',
    });
    const cookie = requireSetCookie(first.headers['set-cookie']).split(';', 1)[0] ?? '';

    await expectInvalidCredential(context.app, '203.0.113.30');
    const sourceLimited = await context.app.inject({
      headers: writeHeaders('203.0.113.30'),
      method: 'POST',
      payload: { accessKey: 'invalid' },
      url: '/api/sessions',
    });
    expect(sourceLimited.statusCode).toBe(429);
    expect(sourceLimited.headers['retry-after']).toBe('60');
    expect(sourceLimited.json()).toEqual({
      error: {
        code: 'SESSION_ATTEMPT_LIMIT',
        message: '登录尝试过于频繁，请稍后重试。',
        retryAfterSeconds: 60,
      },
    });

    await expectInvalidCredential(context.app, '203.0.113.31');
    const globallyLimited = await context.app.inject({
      headers: writeHeaders('203.0.113.32'),
      method: 'POST',
      payload: { accessKey: 'invalid' },
      url: '/api/sessions',
    });
    expect(globallyLimited.statusCode).toBe(429);

    const existingSession = await context.app.inject({
      headers: { cookie, 'x-forwarded-for': '198.51.100.50' },
      method: 'GET',
      url: '/api/session',
    });
    expect(existingSession.statusCode).toBe(200);
    expect(existingSession.json()).toMatchObject({ kind: 'member', memberId: context.memberId });
  });

  it('rejects missing or cross-origin session writes without revoking the session', async () => {
    const context = await createTestContext();
    for (const origin of [undefined, 'https://attacker.example']) {
      const response = await context.app.inject({
        headers: {
          host: 'wb.ifnet.top',
          'x-forwarded-for': '203.0.113.40',
          'x-forwarded-proto': 'https',
          ...(origin ? { origin } : {}),
        },
        method: 'POST',
        payload: { accessKey: context.accessKey },
        url: '/api/sessions',
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        error: { code: 'INVALID_ORIGIN', message: '请求来源无效。' },
      });
    }

    const created = await context.app.inject({
      headers: writeHeaders('203.0.113.40'),
      method: 'POST',
      payload: { accessKey: context.accessKey },
      url: '/api/sessions',
    });
    const cookie = requireSetCookie(created.headers['set-cookie']).split(';', 1)[0] ?? '';

    for (const origin of [undefined, 'https://attacker.example']) {
      const response = await context.app.inject({
        headers: {
          cookie,
          host: 'wb.ifnet.top',
          'x-forwarded-for': '203.0.113.40',
          'x-forwarded-proto': 'https',
          ...(origin ? { origin } : {}),
        },
        method: 'DELETE',
        url: '/api/session',
      });
      expect(response.statusCode).toBe(403);
    }

    const stillActive = await context.app.inject({
      headers: { cookie, 'x-forwarded-for': '203.0.113.40' },
      method: 'GET',
      url: '/api/session',
    });
    expect(stillActive.json()).toMatchObject({ kind: 'member', memberId: context.memberId });
  });
});

async function createTestContext(options: { globalLimit?: number; perIpLimit?: number } = {}) {
  const repository = new MemoryIdentityRepository();
  const logEvents: unknown[] = [];
  const observability: StructuredLogger = {
    error: (event, fields) => logEvents.push({ event, fields, level: 'error' }),
    info: (event, fields) => logEvents.push({ event, fields, level: 'info' }),
    warn: (event, fields) => logEvents.push({ event, fields, level: 'warn' }),
  };
  const administration = createIdentityAdministration(repository, { observability });
  const member = await administration.createMember({ displayName: '成员一', now });
  const issued = await administration.issueCredential({
    label: 'Mac mini',
    memberId: member.id,
    now,
  });
  logEvents.length = 0;
  const externalServices = { ...createFailClosedExternalServices(), now: () => now };
  const app = buildApp({
    checkReadiness: async () => ({
      disk: { status: 'ok' },
      downloads: { status: 'ok' },
      redis: { status: 'ok' },
      worker: { status: 'ok' },
    }),
    externalServices,
    identity: createIdentityModule(repository),
    observability,
    sessionAttemptLimiter: createMemorySessionAttemptLimiter(options),
  });
  apps.push(app);
  return {
    accessKey: issued.accessKey,
    administration,
    app,
    credentialId: issued.credential.id,
    logEvents,
    memberId: member.id,
    repository,
  };
}

function writeHeaders(clientIp: string) {
  return {
    host: 'wb.ifnet.top',
    origin: 'https://wb.ifnet.top',
    'x-forwarded-for': clientIp,
    'x-forwarded-proto': 'https',
  };
}

async function expectInvalidCredential(
  app: ReturnType<typeof buildApp>,
  clientIp: string,
): Promise<void> {
  const response = await app.inject({
    headers: writeHeaders(clientIp),
    method: 'POST',
    payload: { accessKey: 'invalid' },
    url: '/api/sessions',
  });
  expect(response.statusCode).toBe(401);
}

function requireSetCookie(value: number | string | string[] | undefined): string {
  const cookie = Array.isArray(value) ? value[0] : value;
  if (typeof cookie !== 'string') throw new Error('Expected Set-Cookie header');
  return cookie;
}
