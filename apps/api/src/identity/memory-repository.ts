import type { AccessKeyCredential, Member, MemberSession, MemberStatus } from './model.js';
import type {
  CredentialRevocationResult,
  IdentityRepository,
  MemberStatusUpdateResult,
} from './repository.js';

export class MemoryIdentityRepository implements IdentityRepository {
  private readonly credentials = new Map<string, AccessKeyCredential>();
  private readonly members = new Map<string, Member>();
  private readonly sessions = new Map<string, MemberSession>();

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

  async deleteSession(idDigest: string): Promise<void> {
    this.sessions.delete(idDigest);
  }

  async deleteSessionsForCredential(credentialId: string): Promise<number> {
    return this.deleteSessionsMatching((session) => session.credentialId === credentialId);
  }

  async deleteSessionsForMember(memberId: string): Promise<number> {
    return this.deleteSessionsMatching((session) => session.memberId === memberId);
  }

  async getCredential(id: string): Promise<AccessKeyCredential | undefined> {
    return cloneOptional(this.credentials.get(id));
  }

  async getMember(id: string): Promise<Member | undefined> {
    return cloneOptional(this.members.get(id));
  }

  async getSession(idDigest: string): Promise<MemberSession | undefined> {
    return cloneOptional(this.sessions.get(idDigest));
  }

  async listCredentials(memberId: string): Promise<AccessKeyCredential[]> {
    return [...this.credentials.values()]
      .filter((credential) => credential.memberId === memberId)
      .map((credential) => structuredClone(credential))
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  }

  async listMembers(): Promise<Member[]> {
    return [...this.members.values()]
      .map((member) => structuredClone(member))
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  }

  async putCredential(credential: AccessKeyCredential): Promise<void> {
    this.credentials.set(credential.id, structuredClone(credential));
  }

  async putMember(member: Member): Promise<void> {
    this.members.set(member.id, structuredClone(member));
  }

  async revokeCredential(
    id: string,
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
    id: string,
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
