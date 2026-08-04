import type { AccessKeyCredential, Member, MemberSession } from './model.js';

export interface IdentityRepository {
  createSession(session: MemberSession, credentialLastUsedAt: number): Promise<boolean>;
  deleteSession(idDigest: string): Promise<void>;
  deleteSessionsForCredential(credentialId: string): Promise<number>;
  deleteSessionsForMember(memberId: string): Promise<number>;
  getCredential(id: string): Promise<AccessKeyCredential | undefined>;
  getMember(id: string): Promise<Member | undefined>;
  getSession(idDigest: string): Promise<MemberSession | undefined>;
  listCredentials(memberId: string): Promise<AccessKeyCredential[]>;
  listMembers(): Promise<Member[]>;
  putCredential(credential: AccessKeyCredential): Promise<void>;
  putMember(member: Member): Promise<void>;
}
