export interface VerifiedIdentity {
  readonly subjectId: string;
  readonly sessionRef: string;
  readonly identityVersion: number;
  readonly verifiedAt: string;
}
export interface TenantContext extends VerifiedIdentity {
  readonly selectedTenantId: string;
}
export interface BusinessScope {
  readonly targetTenantId: string;
  readonly resource: string;
  readonly action: string;
}
export type PermitKind = 'READ' | 'WRITE' | 'EFFECT';
