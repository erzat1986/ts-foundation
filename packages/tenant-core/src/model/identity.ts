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

// 宿主适配器应核实当前身份/会话版本及撤销状态，不能仅信任verifiedAt快照。
export type IdentityRevalidator = (identity: VerifiedIdentity) => Promise<void>;
