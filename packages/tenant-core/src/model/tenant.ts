export type TenantId = string;
export type TenantLocalState = 'ACTIVE' | 'INACTIVE' | 'ARCHIVED' | 'PURGING' | 'PURGED';
export type ProvisioningState = 'PENDING' | 'PROVISIONING' | 'READY' | 'FAILED';
export type IsolationMode = 'SHARED' | 'DEDICATED';
export interface TenantAvailability {
  readonly localState: TenantLocalState;
  readonly provisioningState: ProvisioningState;
}
export interface Tenant extends TenantAvailability {
  readonly id: TenantId;
  readonly parentId: TenantId | null;
  readonly name: string;
  readonly description?: string;
  readonly orderKey?: string;
  readonly isolationMode: IsolationMode;
  readonly version: number;
}
/** 服务端在同一授权读取范围内计算的租户可用性视图。 */
export interface TenantReadView extends Tenant {
  readonly effectiveActive: boolean;
  readonly blockingAncestorId: string | null;
  readonly leaf: boolean;
}
/** Tree-page rows carry the traversal depth; ordinary tenant reads do not. */
export interface TenantTreeReadView extends TenantReadView { readonly depth: number; }
// 输入必须包含目标自身及完整祖先链；空集合不能推导可用。
export function effectiveTenantState(lineage: readonly TenantAvailability[]): boolean {
  return lineage.length > 0 && lineage.every(node => node.localState === 'ACTIVE' && node.provisioningState === 'READY');
}
