import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';

import { digestSecret, parseAccessKey, secretMatches } from './access-key.js';
import type { MemberIdentity, RequestIdentity, VisitorIdentity } from './model.js';
import type { IdentityRepository } from './repository.js';

export const MEMBER_SESSION_COOKIE = '__Host-wb_session';
export const MEMBER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const SESSION_SECRET_BYTES = 32;
const SESSION_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface IdentityModule {
  createSession(input: {
    accessKey: string;
    clientIp: string;
    now: number;
  }): Promise<SessionResult>;
  resolveRequest(input: {
    clientIp: string;
    cookieHeader?: string;
    now: number;
  }): Promise<RequestIdentity>;
  revokeSession(input: { cookieHeader?: string; now: number }): Promise<RevokeSessionResult>;
}

export interface SessionResult {
  identity: MemberIdentity;
  setCookie: string;
}

export interface RevokeSessionResult {
  setCookie: string;
}

export class InvalidCredentialError extends Error {
  constructor() {
    super('invalid credential');
    this.name = 'InvalidCredentialError';
  }
}

export function createIdentityModule(
  repository: IdentityRepository,
  options: { generateRandomBytes?: (size: number) => Buffer } = {},
): IdentityModule {
  const generateRandomBytes = options.generateRandomBytes ?? randomBytes;

  return {
    async createSession(input) {
      const parsed = parseAccessKey(input.accessKey);
      if (!parsed) throw new InvalidCredentialError();
      const credential = await repository.getCredential(parsed.credentialId);
      if (
        !credential ||
        credential.status !== 'active' ||
        !secretMatches(credential.secretDigest, parsed.secret)
      ) {
        throw new InvalidCredentialError();
      }
      const member = await repository.getMember(credential.memberId);
      if (!member || member.status !== 'active') throw new InvalidCredentialError();

      const sessionSecret = generateRandomBytes(SESSION_SECRET_BYTES).toString('base64url');
      if (!SESSION_SECRET_PATTERN.test(sessionSecret)) {
        throw new Error('Random source returned an invalid session secret');
      }
      const sessionIdDigest = digestSecret(sessionSecret);
      const expiresAt = input.now + MEMBER_SESSION_TTL_SECONDS * 1_000;
      const stored = await repository.createSession(
        {
          createdAt: input.now,
          credentialId: credential.id,
          expiresAt,
          idDigest: sessionIdDigest,
          memberId: member.id,
        },
        input.now,
      );
      if (!stored) throw new InvalidCredentialError();

      return {
        identity: memberIdentity(member, normalizeClientIp(input.clientIp), sessionIdDigest),
        setCookie: createSessionCookie(sessionSecret, MEMBER_SESSION_TTL_SECONDS),
      };
    },

    async resolveRequest(input) {
      const clientIp = normalizeClientIp(input.clientIp);
      const sessionSecret = readCookie(input.cookieHeader, MEMBER_SESSION_COOKIE);
      if (!sessionSecret || !SESSION_SECRET_PATTERN.test(sessionSecret)) {
        return visitorIdentity(clientIp);
      }
      const sessionIdDigest = digestSecret(sessionSecret);
      const session = await repository.getSession(sessionIdDigest);
      if (!session) return visitorIdentity(clientIp);
      if (session.expiresAt <= input.now) {
        await repository.deleteSession(sessionIdDigest);
        return visitorIdentity(clientIp);
      }
      const [member, credential] = await Promise.all([
        repository.getMember(session.memberId),
        repository.getCredential(session.credentialId),
      ]);
      if (
        !member ||
        member.status !== 'active' ||
        !credential ||
        credential.status !== 'active' ||
        credential.memberId !== member.id
      ) {
        await repository.deleteSession(sessionIdDigest);
        return visitorIdentity(clientIp);
      }
      return memberIdentity(member, clientIp, sessionIdDigest);
    },

    async revokeSession(input) {
      const sessionSecret = readCookie(input.cookieHeader, MEMBER_SESSION_COOKIE);
      if (sessionSecret && SESSION_SECRET_PATTERN.test(sessionSecret)) {
        await repository.deleteSession(digestSecret(sessionSecret));
      }
      return { setCookie: createSessionCookie('', 0) };
    },
  };
}

function visitorIdentity(clientIp: string): VisitorIdentity {
  const subject = `visitor:ip:${clientIp}`;
  return {
    clientIp,
    kind: 'visitor',
    quotaProfileId: 'visitor',
    taskOwner: subject,
    usageSubject: subject,
  };
}

function memberIdentity(
  member: { displayName: string; id: string; quotaProfileId: string },
  clientIp: string,
  sessionIdDigest: string,
): MemberIdentity {
  const subject = `member:${member.id}`;
  return {
    clientIp,
    displayName: member.displayName,
    kind: 'member',
    memberId: member.id,
    quotaProfileId: member.quotaProfileId,
    sessionIdDigest,
    taskOwner: subject,
    usageSubject: subject,
  };
}

function createSessionCookie(value: string, maxAge: number): string {
  return `${MEMBER_SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  return cookieHeader
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function normalizeClientIp(value: string): string {
  const normalizedValue = value.toLowerCase();
  const ip = normalizedValue.startsWith('::ffff:')
    ? normalizedValue.slice('::ffff:'.length)
    : normalizedValue;
  if (isIP(ip) === 0) throw new Error(`Invalid client IP address: ${value}`);
  if (isIP(ip) === 4) return ip;
  return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
}
