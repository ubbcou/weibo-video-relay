import { createHash, timingSafeEqual } from 'node:crypto';

export function createTaskAuthorizationHash(clientIp: string, tokenHash: string): string {
  return createHash('sha256').update(tokenHash).update('\0').update(clientIp).digest('base64url');
}

export function taskAuthorizationMatches(
  authorizationHash: string,
  clientIp: string,
  tokenHash: string,
): boolean {
  const actualHash = createTaskAuthorizationHash(clientIp, tokenHash);
  return timingSafeDigestEqual(authorizationHash, actualHash);
}

export function timingSafeDigestEqual(expectedDigest: string, actualDigest: string): boolean {
  const expected = Buffer.from(expectedDigest);
  const actual = Buffer.from(actualDigest);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
