export type MemberStatus = 'active' | 'suspended';
export type CredentialStatus = 'active' | 'revoked';

type BrandedString<Brand extends string> = string & { readonly __brand: Brand };

export type MemberId = BrandedString<'MemberId'>;
export type CredentialId = BrandedString<'CredentialId'>;
export type SessionIdDigest = BrandedString<'SessionIdDigest'>;

export function asMemberId(value: string): MemberId {
  return value as MemberId;
}

export function asCredentialId(value: string): CredentialId {
  return value as CredentialId;
}

export function asSessionIdDigest(value: string): SessionIdDigest {
  return value as SessionIdDigest;
}

export function compareIdentityRecords(
  left: { createdAt: number; id: string },
  right: { createdAt: number; id: string },
): number {
  return left.createdAt - right.createdAt || left.id.localeCompare(right.id);
}

export interface Member {
  createdAt: number;
  displayName: string;
  id: MemberId;
  quotaProfileId: string;
  status: MemberStatus;
  updatedAt: number;
}

export interface AccessKeyCredential {
  createdAt: number;
  id: CredentialId;
  label: string;
  lastUsedAt?: number;
  memberId: MemberId;
  revokedAt?: number;
  secretDigest: string;
  status: CredentialStatus;
}

export interface MemberSession {
  createdAt: number;
  credentialId: CredentialId;
  expiresAt: number;
  idDigest: SessionIdDigest;
  memberId: MemberId;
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
  memberId: MemberId;
  quotaProfileId: string;
  taskOwner: string;
  usageSubject: string;
}
