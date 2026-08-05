import { describe, expect, it } from 'vitest';

import { createVisitorIdentity } from '../src/identity/identity-module.js';
import { createMemoryPreviewProtectionStore } from '../src/preview/preview-protection.js';
import { createPrivilegedQuotaPolicy } from '../src/runtime/privileged-quota.js';

describe('privileged quota configuration', () => {
  it('returns privileged limits only for configured normalized IP addresses', () => {
    const policy = createPrivilegedQuotaPolicy({
      PRIVILEGED_DOWNLOAD_DAILY_LIMIT: '80',
      PRIVILEGED_DOWNLOAD_MINUTE_LIMIT: '15',
      PRIVILEGED_IPS: '203.0.113.8, 2001:0db8:0:0:0:0:0:8',
      PRIVILEGED_PREVIEW_DAILY_LIMIT: '160',
      PRIVILEGED_PREVIEW_MINUTE_LIMIT: '25',
    });

    expect(policy.resolveDownloadRateLimits(visitor('::ffff:203.0.113.8'))).toEqual({
      dailyLimit: 80,
      minuteLimit: 15,
    });
    expect(policy.resolvePreviewRateLimits(visitor('2001:db8::8'))).toEqual({
      dailyLimit: 160,
      minuteLimit: 25,
    });
    expect(policy.resolveDownloadRateLimits(visitor('203.0.113.9'))).toBeUndefined();
    expect(policy.resolvePreviewRateLimits(visitor('203.0.113.9'))).toBeUndefined();
    expect(policy.resolveDownloadRateLimits(visitor('not-an-ip'))).toBeUndefined();
    expect(policy.resolveDownloadRateLimits(member('203.0.113.9'))).toEqual({
      dailyLimit: 80,
      minuteLimit: 15,
    });
  });

  it('uses safe privileged defaults when only the IP list is configured', () => {
    const policy = createPrivilegedQuotaPolicy({ PRIVILEGED_IPS: '203.0.113.8' });

    expect(policy.resolveDownloadRateLimits(visitor('203.0.113.8'))).toEqual({
      dailyLimit: 100,
      minuteLimit: 20,
    });
    expect(policy.resolvePreviewRateLimits(visitor('203.0.113.8'))).toEqual({
      dailyLimit: 200,
      minuteLimit: 30,
    });
  });

  it('rejects invalid IP addresses and limits instead of silently weakening configuration', () => {
    expect(() => createPrivilegedQuotaPolicy({ PRIVILEGED_IPS: 'not-an-ip' })).toThrow(
      'Invalid privileged IP address',
    );
    expect(() =>
      createPrivilegedQuotaPolicy({
        PRIVILEGED_DOWNLOAD_DAILY_LIMIT: '0',
        PRIVILEGED_IPS: '203.0.113.8',
      }),
    ).toThrow('PRIVILEGED_DOWNLOAD_DAILY_LIMIT must be a positive integer');
  });

  it('applies privileged preview limits without changing ordinary visitor limits', async () => {
    const policy = createPrivilegedQuotaPolicy({
      PRIVILEGED_IPS: '203.0.113.8',
      PRIVILEGED_PREVIEW_DAILY_LIMIT: '3',
      PRIVILEGED_PREVIEW_MINUTE_LIMIT: '3',
    });
    const store = createMemoryPreviewProtectionStore();
    const now = Date.UTC(2026, 6, 30, 8);
    const limits = policy.resolvePreviewRateLimits(visitor('203.0.113.8'));
    const privilegedSubject = createVisitorIdentity('203.0.113.8').usageSubject;
    const ordinarySubject = createVisitorIdentity('203.0.113.9').usageSubject;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await store.consumeQuota(privilegedSubject, now, limits)).allowed).toBe(true);
    }
    expect(await store.consumeQuota(privilegedSubject, now, limits)).toMatchObject({
      allowed: false,
      limit: 'minute',
      quota: { dailyRemaining: 0, minuteRemaining: 0 },
    });
    expect(await store.consumeQuota(ordinarySubject, now)).toMatchObject({
      allowed: true,
      quota: { dailyRemaining: 19, minuteRemaining: 9 },
    });
  });
});

function visitor(clientIp: string) {
  return { clientIp, quotaProfileId: 'visitor' };
}

function member(clientIp: string) {
  return { clientIp, quotaProfileId: 'member' };
}
