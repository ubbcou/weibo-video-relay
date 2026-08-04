import type { AccessKeyCredential, Member, MemberSession, MemberStatus } from './model.js';

export interface CredentialRevocationResult {
  credential: AccessKeyCredential;
  deletedSessions: number;
}

export interface MemberStatusUpdateResult {
  deletedSessions: number;
  member: Member;
}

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
  revokeCredential(id: string, revokedAt: number): Promise<CredentialRevocationResult | undefined>;
  updateMemberStatus(
    id: string,
    status: MemberStatus,
    updatedAt: number,
  ): Promise<MemberStatusUpdateResult | undefined>;
}
