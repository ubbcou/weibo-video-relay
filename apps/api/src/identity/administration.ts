import { randomBytes } from 'node:crypto';

import { noopLogger, type StructuredLogger } from '@ifnet/observability';

import { issueAccessKey } from './access-key.js';
import {
  asMemberId,
  type AccessKeyCredential,
  type CredentialId,
  type Member,
  type MemberId,
  type MemberStatus,
} from './model.js';
import type { IdentityRepository } from './repository.js';

const MEMBER_ID_BYTES = 16;
const MAX_CREATE_ATTEMPTS = 5;

export interface IdentityAdministration {
  createMember(input: { displayName: string; now: number }): Promise<Member>;
  inviteMember(input: {
    deviceLabel: string;
    displayName: string;
    now: number;
  }): Promise<InvitedMember>;
  issueCredential(input: {
    label: string;
    memberId: MemberId;
    now: number;
  }): Promise<IssuedCredential>;
  listCredentials(memberId: MemberId): Promise<CredentialSummary[]>;
  listMembers(): Promise<Member[]>;
  revokeAllSessions(memberId: MemberId): Promise<number>;
  revokeCredential(credentialId: CredentialId, now: number): Promise<CredentialSummary>;
  setMemberStatus(memberId: MemberId, status: MemberStatus, now: number): Promise<Member>;
}

export interface IssuedCredential {
  accessKey: string;
  credential: CredentialSummary;
}

export interface InvitedMember extends IssuedCredential {
  member: Member;
}

export type CredentialSummary = Omit<AccessKeyCredential, 'secretDigest'>;

export class IdentityAdministrationError extends Error {
  constructor(readonly failure: 'credential_not_found' | 'invalid_input' | 'member_not_found') {
    super(failure);
    this.name = 'IdentityAdministrationError';
  }
}

export function createIdentityAdministration(
  repository: IdentityRepository,
  options: {
    generateRandomBytes?: (size: number) => Buffer;
    observability?: StructuredLogger;
  } = {},
): IdentityAdministration {
  const generateRandomBytes = options.generateRandomBytes ?? randomBytes;
  const observability = options.observability ?? noopLogger;

  return {
    async createMember(input) {
      return allocateMember(
        input.displayName,
        input.now,
        generateRandomBytes,
        'Could not allocate a unique member ID',
        async (member) => {
          if (await repository.getMember(member.id)) return undefined;
          await repository.putMember(member);
          observability.info('identity.member_created', { memberId: member.id });
          return member;
        },
      );
    },

    async inviteMember(input) {
      const deviceLabel = requireLabel(input.deviceLabel);
      return allocateMember(
        input.displayName,
        input.now,
        generateRandomBytes,
        'Could not allocate unique member and credential IDs',
        async (member) => {
          const issued = issueAccessKey(generateRandomBytes);
          const credential = createCredentialRecord(member, deviceLabel, input.now, issued);
          if (!(await repository.createMemberWithCredential(member, credential))) return undefined;
          observability.info('identity.member_invited', { memberId: member.id });
          return {
            accessKey: issued.accessKey,
            credential: credentialSummary(credential),
            member,
          };
        },
      );
    },

    async issueCredential(input) {
      const member = await requireMember(repository, input.memberId);
      if (member.status !== 'active') throw new IdentityAdministrationError('invalid_input');
      const label = requireLabel(input.label);
      const issued = issueAccessKey(generateRandomBytes);
      const credential = createCredentialRecord(member, label, input.now, issued);
      await repository.putCredential(credential);
      observability.info('identity.credential_issued', {
        memberId: member.id,
      });
      return { accessKey: issued.accessKey, credential: credentialSummary(credential) };
    },

    async listCredentials(memberId) {
      return (await repository.listCredentials(memberId)).map(credentialSummary);
    },
    listMembers: () => repository.listMembers(),

    async revokeAllSessions(memberId) {
      await requireMember(repository, memberId);
      const deleted = await repository.deleteSessionsForMember(memberId);
      observability.info('identity.member_sessions_revoked', { deleted, memberId });
      return deleted;
    },

    async revokeCredential(credentialId, now) {
      const result = await repository.revokeCredential(credentialId, now);
      if (!result) throw new IdentityAdministrationError('credential_not_found');
      observability.info('identity.credential_revoked', {
        deleted: result.deletedSessions,
        memberId: result.credential.memberId,
      });
      return credentialSummary(result.credential);
    },

    async setMemberStatus(memberId, status, now) {
      const result = await repository.updateMemberStatus(memberId, status, now);
      if (!result) throw new IdentityAdministrationError('member_not_found');
      observability.info('identity.member_status_changed', {
        deleted: result.deletedSessions,
        memberId,
        status,
      });
      return result.member;
    },
  };
}

async function allocateMember<Result>(
  displayNameValue: string,
  now: number,
  generateRandomBytes: (size: number) => Buffer,
  failureMessage: string,
  persist: (member: Member) => Promise<Result | undefined>,
): Promise<Result> {
  const displayName = requireLabel(displayNameValue);
  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    const result = await persist(createMemberRecord(displayName, now, generateRandomBytes));
    if (result !== undefined) return result;
  }
  throw new Error(failureMessage);
}

function createMemberRecord(
  displayName: string,
  now: number,
  generateRandomBytes: (size: number) => Buffer,
): Member {
  return {
    createdAt: now,
    displayName,
    id: asMemberId(`mem_${generateRandomBytes(MEMBER_ID_BYTES).toString('base64url')}`),
    quotaProfileId: 'member',
    status: 'active',
    updatedAt: now,
  };
}

function createCredentialRecord(
  member: Member,
  label: string,
  now: number,
  issued: ReturnType<typeof issueAccessKey>,
): AccessKeyCredential {
  return {
    createdAt: now,
    id: issued.credentialId,
    label,
    memberId: member.id,
    secretDigest: issued.secretDigest,
    status: 'active',
  };
}

async function requireMember(repository: IdentityRepository, memberId: MemberId): Promise<Member> {
  const member = await repository.getMember(memberId);
  if (!member) throw new IdentityAdministrationError('member_not_found');
  return member;
}

function requireLabel(value: string): string {
  const label = value.trim();
  if (label.length === 0 || label.length > 100) {
    throw new IdentityAdministrationError('invalid_input');
  }
  return label;
}

function credentialSummary(credential: AccessKeyCredential): CredentialSummary {
  const { secretDigest: _secretDigest, ...summary } = credential;
  return summary;
}
