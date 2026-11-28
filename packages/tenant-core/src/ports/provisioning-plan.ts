import type { ManagementPolicy } from '../model/administration.js';
import type { ProvisioningState } from '../model/tenant.js';
import type { AuditEntry, OutboxEntry } from './index.js';
import type { ProvisioningPlan } from '../model/provisioning-plan.js';

export interface ProvisioningPlanRepository {
  /** 与M10-A开通请求共享租户行锁，串行化plan修改和workflow版本pin。 */
  lockTenant(tenantId: string): Promise<void>;
  getProvisioningState(tenantId: string): Promise<ProvisioningState | null>;
  getCurrent(tenantId: string): Promise<ProvisioningPlan | null>;
  putVersioned(plan: ProvisioningPlan, expectedVersion: number | null, audit: Pick<AuditEntry, 'actorId' | 'requestId'>): Promise<void>;
  assertNoActiveWorkflow(tenantId: string): Promise<void>;
  assertNoUnknownExternalResource(tenantId: string): Promise<void>;
}

export interface ProvisioningPlanTransactionScope {
  readonly management: Pick<ManagementPolicy, 'checkManagement'>;
  readonly plans: ProvisioningPlanRepository;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}

export interface ProvisioningPlanUnitOfWork {
  transaction<T>(work: (scope: ProvisioningPlanTransactionScope) => Promise<T>): Promise<T>;
}
