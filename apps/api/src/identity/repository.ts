import type { AccessKeyCredential, Member, MemberSession } from './model.js';

export interface IdentityRepository {
  createSession(session: MemberSession, credentialLastUsedAt: number): Promise<void>;
  deleteSession(idDigest: string): Promise<void>;
  getCredential(id: string): Promise<AccessKeyCredential | undefined>;
  getMember(id: string): Promise<Member | undefined>;
  getSession(idDigest: string): Promise<MemberSession | undefined>;
  putCredential(credential: AccessKeyCredential): Promise<void>;
  putMember(member: Member): Promise<void>;
}
