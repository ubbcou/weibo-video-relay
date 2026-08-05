import { createHash, timingSafeEqual } from 'node:crypto';

export interface StoredTaskAuthorization {
  authorizationHash: string;
  authorizationVersion: 2;
  ownerSubject: string;
}

export interface PresentedTaskAuthorization {
  ownerSubject: string;
  tokenHash: string;
}

function createTaskAuthorizationHash(ownerSubject: string, tokenHash: string): string {
  return createHash('sha256')
    .update(tokenHash)
    .update('\0')
    .update(ownerSubject)
    .digest('base64url');
}

export function createTaskAuthorization(
  ownerSubject: string,
  tokenHash: string,
): StoredTaskAuthorization {
  return {
    authorizationHash: createTaskAuthorizationHash(ownerSubject, tokenHash),
    authorizationVersion: 2,
    ownerSubject,
  };
}

export function createTaskAuthorizationFromV2(
  value: unknown,
  tokenHash: string,
): StoredTaskAuthorization | null {
  const ownerSubject = readTaskOwnerSubject(value);
  return ownerSubject ? createTaskAuthorization(ownerSubject, tokenHash) : null;
}

export function parseStoredTaskAuthorization(value: unknown): StoredTaskAuthorization | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const ownerSubject = readTaskOwnerSubject(record);
  if (!ownerSubject || typeof record.authorizationHash !== 'string') return null;
  return {
    authorizationHash: record.authorizationHash,
    authorizationVersion: 2,
    ownerSubject,
  };
}

export function readTaskOwnerSubject(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  return record.authorizationVersion === 2 &&
    typeof record.ownerSubject === 'string' &&
    record.ownerSubject !== ''
    ? record.ownerSubject
    : null;
}

export function taskAuthorizationMatches(
  stored: StoredTaskAuthorization,
  presented: PresentedTaskAuthorization,
): boolean {
  return (
    stored.authorizationVersion === 2 &&
    stored.ownerSubject === presented.ownerSubject &&
    timingSafeDigestEqual(
      stored.authorizationHash,
      createTaskAuthorizationHash(presented.ownerSubject, presented.tokenHash),
    )
  );
}

export function timingSafeDigestEqual(expectedDigest: string, actualDigest: string): boolean {
  const expected = Buffer.from(expectedDigest);
  const actual = Buffer.from(actualDigest);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
