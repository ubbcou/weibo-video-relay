import { createHmac, randomBytes } from 'node:crypto';

import { digestSecret, parseAccessKey, secretMatches } from './access-key.js';
import { normalizeClientIp } from './client-ip.js';
import {
  asCredentialId,
  asMemberId,
  asSessionIdDigest,
  type MemberIdentity,
  type MemberId,
  type RequestIdentity,
  type VisitorIdentity,
} from './model.js';
import type { IdentityRepository } from './repository.js';

export const MEMBER_SESSION_COOKIE = '__Host-wb_session';
export const MEMBER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const SESSION_SECRET_BYTES = 32;
const SESSION_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DUMMY_CREDENTIAL_ID = asCredentialId('00000000000000000000000000000000');
const DUMMY_MEMBER_ID = asMemberId('mem_dummy');
const DUMMY_SECRET = 'A'.repeat(43);
const DUMMY_SECRET_DIGEST = digestSecret(DUMMY_SECRET);
export const DEFAULT_VISITOR_SUBJECT_SECRET = 'development-visitor-subject-secret';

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
  revokeSession(input: { cookieHeader?: string }): Promise<RevokeSessionResult>;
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
  options: {
    generateRandomBytes?: (size: number) => Buffer;
    visitorSubjectSecret?: string;
  } = {},
): IdentityModule {
  const generateRandomBytes = options.generateRandomBytes ?? randomBytes;
  const visitorSubjectSecret = options.visitorSubjectSecret ?? DEFAULT_VISITOR_SUBJECT_SECRET;

  return {
    async createSession(input) {
      const parsed = parseAccessKey(input.accessKey);
      const credential = await repository.getCredential(
        parsed?.credentialId ?? DUMMY_CREDENTIAL_ID,
      );
      const secretValid = secretMatches(
        credential?.secretDigest ?? DUMMY_SECRET_DIGEST,
        parsed?.secret ?? DUMMY_SECRET,
      );
      const member = await repository.getMember(credential?.memberId ?? DUMMY_MEMBER_ID);
      if (
        !parsed ||
        !credential ||
        credential.status !== 'active' ||
        !secretValid ||
        !member ||
        member.status !== 'active'
      ) {
        throw new InvalidCredentialError();
      }

      const sessionSecret = generateRandomBytes(SESSION_SECRET_BYTES).toString('base64url');
      if (!SESSION_SECRET_PATTERN.test(sessionSecret)) {
        throw new Error('Random source returned an invalid session secret');
      }
      const sessionIdDigest = asSessionIdDigest(digestSecret(sessionSecret));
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
        identity: memberIdentity(member, normalizeClientIp(input.clientIp)),
        setCookie: createSessionCookie(sessionSecret, MEMBER_SESSION_TTL_SECONDS),
      };
    },

    async resolveRequest(input) {
      const clientIp = normalizeClientIp(input.clientIp);
      const sessionSecret = readCookie(input.cookieHeader, MEMBER_SESSION_COOKIE);
      if (!sessionSecret || !SESSION_SECRET_PATTERN.test(sessionSecret)) {
        return createVisitorIdentity(clientIp, visitorSubjectSecret);
      }
      const sessionIdDigest = asSessionIdDigest(digestSecret(sessionSecret));
      const session = await repository.getSession(sessionIdDigest);
      if (!session) return createVisitorIdentity(clientIp, visitorSubjectSecret);
      if (session.expiresAt <= input.now) {
        await repository.deleteSession(sessionIdDigest);
        return createVisitorIdentity(clientIp, visitorSubjectSecret);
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
        return createVisitorIdentity(clientIp, visitorSubjectSecret);
      }
      return memberIdentity(member, clientIp);
    },

    async revokeSession(input) {
      const sessionSecret = readCookie(input.cookieHeader, MEMBER_SESSION_COOKIE);
      if (sessionSecret && SESSION_SECRET_PATTERN.test(sessionSecret)) {
        await repository.deleteSession(asSessionIdDigest(digestSecret(sessionSecret)));
      }
      return { setCookie: createSessionCookie('', 0) };
    },
  };
}

export function createVisitorIdentity(
  clientIp: string,
  visitorSubjectSecret = DEFAULT_VISITOR_SUBJECT_SECRET,
): VisitorIdentity {
  const normalizedClientIp = normalizeClientIp(clientIp);
  const subject = `visitor:${createHmac('sha256', visitorSubjectSecret)
    .update(normalizedClientIp)
    .digest('base64url')}`;
  return {
    clientIp: normalizedClientIp,
    kind: 'visitor',
    quotaProfileId: 'visitor',
    taskOwner: subject,
    usageSubject: subject,
  };
}

function memberIdentity(
  member: { displayName: string; id: MemberId; quotaProfileId: string },
  clientIp: string,
): MemberIdentity {
  const subject = `member:${member.id}`;
  return {
    clientIp,
    displayName: member.displayName,
    kind: 'member',
    memberId: member.id,
    quotaProfileId: member.quotaProfileId,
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
