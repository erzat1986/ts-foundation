import type { AuditEntry } from './index.js';
import type { ManagementPolicy } from '../model/administration.js';
import type { TenantProvisioningWorkflowType } from '../model/provisioning-request.js';
import type { RequestIdempotencyKey } from './idempotency.js';

export type { RequestIdempotencyKey as ProvisioningRequestIdempotencyKey } from './idempotency.js';

export interface ProvisioningWorkflowRequest {
  readonly id: string;
  readonly tenantId: string;
  readonly type: TenantProvisioningWorkflowType;
  readonly planVersion: number;
  readonly initiatorSubjectId: string;
}

export interface CreateOrReplayProvisioningRequest {
  readonly idempotencyKey: RequestIdempotencyKey;
  readonly inputHash: string;
  readonly workflow: ProvisioningWorkflowRequest;
  readonly audit: AuditEntry;
}

export interface ProvisioningRequestOutcome {
  readonly status: 'CREATED' | 'REPLAYED';
  readonly workflowId: string;
}

export interface ProvisioningRequestHasher {
  hash(canonicalInput: string): Promise<string>;
}

export interface ProvisioningRequestTransactionScope {
  readonly management: Pick<ManagementPolicy, 'checkManagement'>;
  readonly workflowRequests: {
    createOrReplay(input: CreateOrReplayProvisioningRequest): Promise<ProvisioningRequestOutcome>;
  };
}

export interface ProvisioningRequestUnitOfWork {
  transaction<T>(work: (scope: ProvisioningRequestTransactionScope) => Promise<T>): Promise<T>;
}
