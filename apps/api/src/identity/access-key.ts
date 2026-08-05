import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { asCredentialId, type CredentialId } from './model.js';

const ACCESS_KEY_PREFIX = 'wbk';
const CREDENTIAL_ID_BYTES = 16;
const SECRET_BYTES = 32;
const CREDENTIAL_ID_PATTERN = /^[0-9a-f]{32}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ACCESS_KEY_PATTERN = /^wbk_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/;

export interface IssuedAccessKey {
  accessKey: string;
  credentialId: CredentialId;
  secretDigest: string;
}

export interface ParsedAccessKey {
  credentialId: CredentialId;
  secret: string;
}

export function issueAccessKey(
  generateRandomBytes: (size: number) => Buffer = randomBytes,
): IssuedAccessKey {
  const credentialId = asCredentialId(generateRandomBytes(CREDENTIAL_ID_BYTES).toString('hex'));
  const secret = generateRandomBytes(SECRET_BYTES).toString('base64url');
  if (!CREDENTIAL_ID_PATTERN.test(credentialId) || !SECRET_PATTERN.test(secret)) {
    throw new Error('Random source returned an invalid access key');
  }
  return {
    accessKey: `${ACCESS_KEY_PREFIX}_${credentialId}_${secret}`,
    credentialId,
    secretDigest: digestSecret(secret),
  };
}

export function parseAccessKey(value: string): ParsedAccessKey | undefined {
  const match = ACCESS_KEY_PATTERN.exec(value);
  if (!match) return undefined;
  const [, credentialId, secret] = match;
  if (!credentialId || !secret) return undefined;
  return { credentialId: asCredentialId(credentialId), secret };
}

export function digestSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('base64url');
}

export function secretMatches(expectedDigest: string, secret: string): boolean {
  const expected = Buffer.from(expectedDigest, 'base64url');
  const actual = Buffer.from(digestSecret(secret), 'base64url');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
