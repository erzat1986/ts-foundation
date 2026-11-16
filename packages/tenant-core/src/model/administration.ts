import type { VerifiedIdentity, TenantContext } from './identity.js';
export type AdministratorScope = { readonly type: 'PLATFORM' } | { readonly type: 'SUBTREE'; readonly tenantId: string };
export interface AdministratorGrant {
  readonly id: string; readonly subjectId: string; readonly scope: AdministratorScope;
  readonly actions: readonly string[]; readonly isOwner: boolean; readonly state: 'ACTIVE' | 'REVOKED'; readonly version: number;
}
export interface Membership { readonly tenantId: string; readonly subjectId: string; readonly state: 'ACTIVE' | 'REVOKED'; readonly version: number; }
export interface IdentityManagementRepository {
  verifyIdentity(identity: VerifiedIdentity): Promise<void>;
  getEnabledSubjectVersion(subjectId: string): Promise<number>;
  assertCanDisableSubject(subjectId: string): Promise<void>;
  disableSubject(subjectId: string, expectedVersion: number): Promise<number>;
  getOwnedSessionVersion(subjectId: string, sessionRef: string): Promise<number>;
  revokeSession(subjectId: string, sessionRef: string, expectedVersion: number): Promise<number>;
  claimBootstrap(subjectId: string): Promise<void>;
  addMember(tenantId: string, subjectId: string): Promise<Membership>;
  assertMembershipNotPending(tenantId: string, subjectId: string): Promise<void>;
  removeMember(tenantId: string, subjectId: string, expectedVersion: number): Promise<Membership>;
  listMemberships(subjectId: string): Promise<readonly Membership[]>;
  grantAdministrator(grant: AdministratorGrant): Promise<void>;
  getAdministrator(id: string): Promise<AdministratorGrant | null>;
  revokeAdministrator(id: string): Promise<AdministratorGrant>;
}
export interface ManagementPolicy {
  checkManagement(actor: TenantContext, target: string, action: string): Promise<void>;
  checkPlatform(actor: TenantContext, action: string): Promise<void>;
}
