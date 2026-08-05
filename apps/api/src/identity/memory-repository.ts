import {
  compareIdentityRecords,
  type AccessKeyCredential,
  type CredentialId,
  type Member,
  type MemberId,
  type MemberSession,
  type MemberStatus,
  type SessionIdDigest,
} from './model.js';
import type {
  CredentialRevocationResult,
  IdentityRepository,
  MemberStatusUpdateResult,
} from './repository.js';

export class MemoryIdentityRepository implements IdentityRepository {
  private readonly credentials = new Map<CredentialId, AccessKeyCredential>();
  private readonly members = new Map<MemberId, Member>();
  private readonly sessions = new Map<SessionIdDigest, MemberSession>();

  async createMemberWithCredential(
    member: Member,
    credential: AccessKeyCredential,
  ): Promise<boolean> {
    if (credential.memberId !== member.id) {
      throw new Error('Credential member does not match invited member');
    }
    if (this.members.has(member.id) || this.credentials.has(credential.id)) return false;
    this.members.set(member.id, structuredClone(member));
    this.credentials.set(credential.id, structuredClone(credential));
    return true;
  }

  async createSession(session: MemberSession, credentialLastUsedAt: number): Promise<boolean> {
    const credential = this.credentials.get(session.credentialId);
    const member = this.members.get(session.memberId);
    if (
      !credential ||
      credential.status !== 'active' ||
      credential.memberId !== session.memberId ||
      !member ||
      member.status !== 'active'
    ) {
      return false;
    }
    this.sessions.set(session.idDigest, structuredClone(session));
    this.credentials.set(credential.id, {
      ...structuredClone(credential),
      lastUsedAt: credentialLastUsedAt,
    });
    return true;
  }

  async deleteSession(idDigest: SessionIdDigest): Promise<void> {
    this.sessions.delete(idDigest);
  }

  async deleteSessionsForMember(memberId: MemberId): Promise<number> {
    return this.deleteSessionsMatching((session) => session.memberId === memberId);
  }

  async getCredential(id: CredentialId): Promise<AccessKeyCredential | undefined> {
    return cloneOptional(this.credentials.get(id));
  }

  async getMember(id: MemberId): Promise<Member | undefined> {
    return cloneOptional(this.members.get(id));
  }

  async getSession(idDigest: SessionIdDigest): Promise<MemberSession | undefined> {
    return cloneOptional(this.sessions.get(idDigest));
  }

  async listCredentials(memberId: MemberId): Promise<AccessKeyCredential[]> {
    return [...this.credentials.values()]
      .filter((credential) => credential.memberId === memberId)
      .map((credential) => structuredClone(credential))
      .sort(compareIdentityRecords);
  }

  async listMembers(): Promise<Member[]> {
    return [...this.members.values()]
      .map((member) => structuredClone(member))
      .sort(compareIdentityRecords);
  }

  async putCredential(credential: AccessKeyCredential): Promise<void> {
    this.credentials.set(credential.id, structuredClone(credential));
  }

  async putMember(member: Member): Promise<void> {
    this.members.set(member.id, structuredClone(member));
  }

  async revokeCredential(
    id: CredentialId,
    revokedAt: number,
  ): Promise<CredentialRevocationResult | undefined> {
    const credential = this.credentials.get(id);
    if (!credential) return undefined;
    const revoked: AccessKeyCredential = {
      ...credential,
      revokedAt: credential.revokedAt ?? revokedAt,
      status: 'revoked',
    };
    this.credentials.set(id, structuredClone(revoked));
    return {
      credential: structuredClone(revoked),
      deletedSessions: this.deleteSessionsMatching((session) => session.credentialId === id),
    };
  }

  async updateMemberStatus(
    id: MemberId,
    status: MemberStatus,
    updatedAt: number,
  ): Promise<MemberStatusUpdateResult | undefined> {
    const member = this.members.get(id);
    if (!member) return undefined;
    const updated = { ...member, status, updatedAt };
    this.members.set(id, structuredClone(updated));
    return {
      deletedSessions:
        status === 'suspended'
          ? this.deleteSessionsMatching((session) => session.memberId === id)
          : 0,
      member: structuredClone(updated),
    };
  }

  private deleteSessionsMatching(predicate: (session: MemberSession) => boolean): number {
    let deleted = 0;
    for (const [idDigest, session] of this.sessions) {
      if (!predicate(session)) continue;
      this.sessions.delete(idDigest);
      deleted += 1;
    }
    return deleted;
  }
}

function cloneOptional<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : structuredClone(value);
}
