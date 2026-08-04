import { randomBytes } from 'node:crypto';

import { noopLogger, type StructuredLogger } from '@ifnet/observability';

import { issueAccessKey } from './access-key.js';
import type { AccessKeyCredential, Member, MemberStatus } from './model.js';
import type { IdentityRepository } from './repository.js';

const MEMBER_ID_BYTES = 16;
const MAX_CREATE_ATTEMPTS = 5;

export interface IdentityAdministration {
  createMember(input: { displayName: string; now: number }): Promise<Member>;
  issueCredential(input: {
    label: string;
    memberId: string;
    now: number;
  }): Promise<IssuedCredential>;
  listCredentials(memberId: string): Promise<CredentialSummary[]>;
  listMembers(): Promise<Member[]>;
  revokeAllSessions(memberId: string): Promise<number>;
  revokeCredential(credentialId: string, now: number): Promise<CredentialSummary>;
  setMemberStatus(memberId: string, status: MemberStatus, now: number): Promise<Member>;
}

export interface IssuedCredential {
  accessKey: string;
  credential: CredentialSummary;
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
      const displayName = requireLabel(input.displayName);
      for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
        const id = `mem_${generateRandomBytes(MEMBER_ID_BYTES).toString('base64url')}`;
        if (await repository.getMember(id)) continue;
        const member: Member = {
          createdAt: input.now,
          displayName,
          id,
          quotaProfileId: 'member',
          status: 'active',
          updatedAt: input.now,
        };
        await repository.putMember(member);
        observability.info('identity.member_created', { memberId: member.id });
        return member;
      }
      throw new Error('Could not allocate a unique member ID');
    },

    async issueCredential(input) {
      const member = await requireMember(repository, input.memberId);
      if (member.status !== 'active') throw new IdentityAdministrationError('invalid_input');
      const label = requireLabel(input.label);
      const issued = issueAccessKey(generateRandomBytes);
      const credential: AccessKeyCredential = {
        createdAt: input.now,
        id: issued.credentialId,
        label,
        memberId: member.id,
        secretDigest: issued.secretDigest,
        status: 'active',
      };
      await repository.putCredential(credential);
      observability.info('identity.credential_issued', {
        credentialId: credential.id,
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
      const credential = await repository.getCredential(credentialId);
      if (!credential) throw new IdentityAdministrationError('credential_not_found');
      const revoked: AccessKeyCredential = {
        ...credential,
        revokedAt: credential.revokedAt ?? now,
        status: 'revoked',
      };
      await repository.putCredential(revoked);
      const deleted = await repository.deleteSessionsForCredential(credential.id);
      observability.info('identity.credential_revoked', {
        credentialId: credential.id,
        deleted,
        memberId: credential.memberId,
      });
      return credentialSummary(revoked);
    },

    async setMemberStatus(memberId, status, now) {
      const member = await requireMember(repository, memberId);
      const updated = { ...member, status, updatedAt: now };
      await repository.putMember(updated);
      const deleted =
        status === 'suspended' ? await repository.deleteSessionsForMember(memberId) : 0;
      observability.info('identity.member_status_changed', { deleted, memberId, status });
      return updated;
    },
  };
}

async function requireMember(repository: IdentityRepository, memberId: string): Promise<Member> {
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
