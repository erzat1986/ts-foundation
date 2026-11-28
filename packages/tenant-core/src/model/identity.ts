export interface VerifiedIdentity {
  readonly subjectId: string;
  readonly sessionRef: string;
  readonly identityVersion: number;
  readonly verifiedAt: string;
}
export interface TenantContext extends VerifiedIdentity {
  readonly selectedTenantId: string | null;
}
export interface BusinessScope {
  readonly targetTenantId: string;
  readonly resource: string;
  readonly action: string;
}
export type PermitKind = 'READ' | 'WRITE' | 'EFFECT';

// 宿主适配器应核实当前身份/会话版本及撤销状态，不能仅信任verifiedAt快照。
// 仅在确认身份或权限已撤销时抛UNAUTHENTICATED/FORBIDDEN；暂时无法访问身份源时应抛可重试错误，避免永久阻塞工作流。
export type IdentityRevalidator = (identity: VerifiedIdentity) => Promise<void>;
