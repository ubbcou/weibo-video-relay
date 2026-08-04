import type { AccessKeyCredential, Member, MemberSession } from './model.js';
import type { IdentityRepository } from './repository.js';

export class MemoryIdentityRepository implements IdentityRepository {
  private readonly credentials = new Map<string, AccessKeyCredential>();
  private readonly members = new Map<string, Member>();
  private readonly sessions = new Map<string, MemberSession>();

  async createSession(session: MemberSession, credentialLastUsedAt: number): Promise<void> {
    const credential = this.credentials.get(session.credentialId);
    if (!credential) throw new Error('Cannot create a session for a missing credential');
    this.sessions.set(session.idDigest, structuredClone(session));
    this.credentials.set(credential.id, {
      ...structuredClone(credential),
      lastUsedAt: credentialLastUsedAt,
    });
  }

  async deleteSession(idDigest: string): Promise<void> {
    this.sessions.delete(idDigest);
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

  async putCredential(credential: AccessKeyCredential): Promise<void> {
    this.credentials.set(credential.id, structuredClone(credential));
  }

  async putMember(member: Member): Promise<void> {
    this.members.set(member.id, structuredClone(member));
  }
}

function cloneOptional<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : structuredClone(value);
}
