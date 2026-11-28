import type { TenantId } from './tenant.js';

export type TenantProvisioningWorkflowType = 'PROVISION';

export interface TenantProvisioningRequestCommand {
  readonly tenantId: TenantId;
  readonly idempotencyKey: string;
  readonly planVersion: number;
  /** 由HTTP或任务入口提供，用于审计关联，不参与幂等payload计算。 */
  readonly requestId: string;
}

export interface TenantProvisioningRequestResult {
  readonly workflowId: string;
  readonly tenantId: TenantId;
  readonly type: TenantProvisioningWorkflowType;
  readonly planVersion: number;
  readonly initiatorSubjectId: string;
  readonly status: 'CREATED' | 'REPLAYED';
}
