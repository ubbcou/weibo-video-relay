export type MemberStatus = 'active' | 'suspended';
export type CredentialStatus = 'active' | 'revoked';

export interface Member {
  createdAt: number;
  displayName: string;
  id: string;
  quotaProfileId: string;
  status: MemberStatus;
  updatedAt: number;
}

export interface AccessKeyCredential {
  createdAt: number;
  id: string;
  label: string;
  lastUsedAt?: number;
  memberId: string;
  revokedAt?: number;
  secretDigest: string;
  status: CredentialStatus;
}

export interface MemberSession {
  createdAt: number;
  credentialId: string;
  expiresAt: number;
  idDigest: string;
  memberId: string;
}

export type RequestIdentity = VisitorIdentity | MemberIdentity;

export interface VisitorIdentity {
  clientIp: string;
  kind: 'visitor';
  quotaProfileId: 'visitor';
  taskOwner: string;
  usageSubject: string;
}

export interface MemberIdentity {
  clientIp: string;
  displayName: string;
  kind: 'member';
  memberId: string;
  quotaProfileId: string;
  sessionIdDigest: string;
  taskOwner: string;
  usageSubject: string;
}
