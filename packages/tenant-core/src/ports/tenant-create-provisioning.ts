import type { ManagementPolicy } from '../model/administration.js';
import type { ProvisioningPlan } from '../model/provisioning-plan.js';
import type { ProvisioningRequestTransactionScope } from './provisioning-request.js';
import type { ProvisioningPlanTransactionScope } from './provisioning-plan.js';
import type { RequestIdempotencyRepository } from './idempotency.js';
import type { TransactionScope } from './index.js';

export type InitialProvisioningPlan = Omit<ProvisioningPlan, 'tenantId' | 'version' | 'createdAt'>;
export interface TenantCreateProvisioningScope extends TransactionScope {
  readonly management: ManagementPolicy;
  readonly idempotency: RequestIdempotencyRepository;
  readonly plans: ProvisioningPlanTransactionScope['plans'];
  readonly workflowRequests: ProvisioningRequestTransactionScope['workflowRequests'];
}
export interface TenantCreateProvisioningUnitOfWork {
  transaction<T>(work: (scope: TenantCreateProvisioningScope) => Promise<T>): Promise<T>;
}
export type TenantCreateProvisioningPlanFactory = (input: {
  readonly isolationMode: 'SHARED' | 'DEDICATED';
  readonly existingSourceId?: string;
}) => InitialProvisioningPlan;
