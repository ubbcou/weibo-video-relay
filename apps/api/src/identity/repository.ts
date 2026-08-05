import type {
  AccessKeyCredential,
  CredentialId,
  Member,
  MemberId,
  MemberSession,
  MemberStatus,
  SessionIdDigest,
} from './model.js';

export interface CredentialRevocationResult {
  credential: AccessKeyCredential;
  deletedSessions: number;
}

export interface MemberStatusUpdateResult {
  deletedSessions: number;
  member: Member;
}

export interface IdentityRepository {
  createMemberWithCredential(member: Member, credential: AccessKeyCredential): Promise<boolean>;
  createSession(session: MemberSession, credentialLastUsedAt: number): Promise<boolean>;
  deleteSession(idDigest: SessionIdDigest): Promise<void>;
  deleteSessionsForMember(memberId: MemberId): Promise<number>;
  getCredential(id: CredentialId): Promise<AccessKeyCredential | undefined>;
  getMember(id: MemberId): Promise<Member | undefined>;
  getSession(idDigest: SessionIdDigest): Promise<MemberSession | undefined>;
  listCredentials(memberId: MemberId): Promise<AccessKeyCredential[]>;
  listMembers(): Promise<Member[]>;
  putCredential(credential: AccessKeyCredential): Promise<void>;
  putMember(member: Member): Promise<void>;
  revokeCredential(
    id: CredentialId,
    revokedAt: number,
  ): Promise<CredentialRevocationResult | undefined>;
  updateMemberStatus(
    id: MemberId,
    status: MemberStatus,
    updatedAt: number,
  ): Promise<MemberStatusUpdateResult | undefined>;
}
