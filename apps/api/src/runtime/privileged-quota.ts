import { isIP } from 'node:net';

import type { DownloadRateLimits } from '@ifnet/download-accounting';

import type { PreviewRateLimits } from '../preview/preview-protection.js';

const DEFAULT_PRIVILEGED_DOWNLOAD_DAILY_LIMIT = 100;
const DEFAULT_PRIVILEGED_DOWNLOAD_MINUTE_LIMIT = 20;
const DEFAULT_PRIVILEGED_PREVIEW_DAILY_LIMIT = 200;
const DEFAULT_PRIVILEGED_PREVIEW_MINUTE_LIMIT = 30;

export interface QuotaIdentity {
  clientIp: string;
  quotaProfileId: string;
}

export interface QuotaPolicy {
  resolveDownloadRateLimits(identity: QuotaIdentity): DownloadRateLimits | undefined;
  resolvePreviewRateLimits(identity: QuotaIdentity): PreviewRateLimits | undefined;
}

export function createPrivilegedQuotaPolicy(environment: NodeJS.ProcessEnv): QuotaPolicy {
  const privilegedIps = parseIpList(environment.PRIVILEGED_IPS);
  const downloadLimits = {
    dailyLimit: parsePositiveInteger(
      'PRIVILEGED_DOWNLOAD_DAILY_LIMIT',
      environment.PRIVILEGED_DOWNLOAD_DAILY_LIMIT,
      DEFAULT_PRIVILEGED_DOWNLOAD_DAILY_LIMIT,
    ),
    minuteLimit: parsePositiveInteger(
      'PRIVILEGED_DOWNLOAD_MINUTE_LIMIT',
      environment.PRIVILEGED_DOWNLOAD_MINUTE_LIMIT,
      DEFAULT_PRIVILEGED_DOWNLOAD_MINUTE_LIMIT,
    ),
  };
  const previewLimits = {
    dailyLimit: parsePositiveInteger(
      'PRIVILEGED_PREVIEW_DAILY_LIMIT',
      environment.PRIVILEGED_PREVIEW_DAILY_LIMIT,
      DEFAULT_PRIVILEGED_PREVIEW_DAILY_LIMIT,
    ),
    minuteLimit: parsePositiveInteger(
      'PRIVILEGED_PREVIEW_MINUTE_LIMIT',
      environment.PRIVILEGED_PREVIEW_MINUTE_LIMIT,
      DEFAULT_PRIVILEGED_PREVIEW_MINUTE_LIMIT,
    ),
  };
  const isPrivileged = (identity: QuotaIdentity) => {
    if (identity.quotaProfileId === 'member') return true;
    try {
      return privilegedIps.has(normalizeIp(identity.clientIp));
    } catch {
      return false;
    }
  };

  return {
    resolveDownloadRateLimits: (identity) => (isPrivileged(identity) ? downloadLimits : undefined),
    resolvePreviewRateLimits: (identity) => (isPrivileged(identity) ? previewLimits : undefined),
  };
}

function parseIpList(value: string | undefined): ReadonlySet<string> {
  const ips = new Set<string>();
  for (const rawIp of value?.split(',') ?? []) {
    const ip = rawIp.trim();
    if (ip !== '') ips.add(normalizeIp(ip));
  }
  return ips;
}

function normalizeIp(value: string): string {
  const normalizedValue = value.toLowerCase();
  const ip = normalizedValue.startsWith('::ffff:')
    ? normalizedValue.slice('::ffff:'.length)
    : normalizedValue;
  if (isIP(ip) === 0) throw new Error(`Invalid privileged IP address: ${value}`);
  if (isIP(ip) === 4) return ip;
  return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
}

function parsePositiveInteger(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}
