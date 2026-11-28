import type { ManagementPolicy } from '../model/administration.js';
import type { ProvisioningPlan } from '../model/provisioning-plan.js';
import type { ProvisioningOwnership, ProvisioningResource, ProvisioningResourceOutcome, ProvisioningResourceStep } from '../model/provisioning-resource.js';
import type { TenantProvisioningWorkflowType } from '../model/provisioning-request.js';
import type { AuditEntry, OutboxEntry } from './index.js';
import type { ProvisioningExecutionLease } from '../model/provisioning-workflow.js';
import type { ProvisioningWorkflowState } from '../model/provisioning-workflow.js';

export interface ProvisioningWorkflowContext {
  readonly id: string;
  readonly tenantId: string;
  readonly planVersion: number | null;
  readonly type: TenantProvisioningWorkflowType;
  readonly initiatorSubjectId: string;
  readonly authorizedSubjectId: string | null;
  readonly state: ProvisioningWorkflowState;
  readonly owner: string | null;
  readonly attempt: number;
  readonly leaseUntil: string | null;
}

export interface ProvisioningResourceRepository {
  getLatest(workflowId: string): Promise<ProvisioningResource | null>;
  assertExecutionLease(actorSubjectId: string, lease: ProvisioningExecutionLease): Promise<void>;
  create(record: ProvisioningResource, actorSubjectId: string, lease: ProvisioningExecutionLease): Promise<void>;
  compareAndSet(record: ProvisioningResource, expectedVersion: number, actorSubjectId: string, lease: ProvisioningExecutionLease): Promise<void>;
}

export interface ProvisioningResourceTransactionScope {
  readonly management: Pick<ManagementPolicy, 'checkManagement'>;
  readonly workflows: { get(workflowId: string): Promise<ProvisioningWorkflowContext | null> };
  readonly plans: { get(tenantId: string, version: number): Promise<ProvisioningPlan | null> };
  readonly resources: ProvisioningResourceRepository;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}

export interface ProvisioningResourceUnitOfWork {
  transaction<T>(work: (scope: ProvisioningResourceTransactionScope) => Promise<T>): Promise<T>;
}

export interface ProvisioningProviderInput {
  readonly workflowId: string;
  readonly tenantId: string;
  readonly planVersion: number;
  readonly operationKey: string;
  readonly providerId: string;
  readonly targetRef: string;
  /** Current fencing token; providers must carry it to the effect boundary. */
  readonly lease: ProvisioningExecutionLease;
}

export interface ProvisioningProviderOutcome {
  readonly status: ProvisioningResourceOutcome;
  /** MIGRATE/VERIFY confirmation also requires a receipt or non-empty proof; CREATE/ADOPT use ownership evidence. */
  readonly resourceRef?: string;
  readonly ownership?: ProvisioningOwnership;
  readonly receiptRef?: string | null;
  readonly runtimeSecretRef?: string | null;
  readonly proof?: Readonly<Record<string, string | number | boolean | null>>;
}

export type ProvisioningEvidenceOutcome =
  | { readonly status: 'CONFIRMED'; readonly resourceRef: string; readonly ownership: 'CREATED_BY_JOB';
      readonly runtimeSecretRef: string; readonly evidenceDigest: string; readonly proof?: Readonly<Record<string, string | number | boolean | null>> }
  | { readonly status: 'FAILED_NO_EFFECT'; readonly evidenceDigest: string }
  | { readonly status: 'UNKNOWN'; readonly evidenceDigest?: string };

/** No delete, DROP, or arbitrary migration-SQL capability is present in this Core port. */
export interface ProvisioningResourceProvider {
  /** Use operationKey as the idempotency key for any external write. */
  create(input: ProvisioningProviderInput): Promise<ProvisioningProviderOutcome>;
  lookup(input: ProvisioningProviderInput): Promise<ProvisioningProviderOutcome>;
  /** Read-only verification of an opaque evidence reference; it must never create or delete a resource. */
  reconcileCreate?(input: ProvisioningProviderInput, evidenceRef: string): Promise<ProvisioningEvidenceOutcome>;
  /** UNKNOWN ADOPT is deliberately blocked; Core will not replay this operation automatically. */
  adopt(input: ProvisioningProviderInput): Promise<ProvisioningProviderOutcome>;
  /**
   * UNKNOWN MIGRATE is retried with the same operationKey and pinned migrationPolicyId.
   * Providers must resume or return the same durable result for that key, never start a duplicate migration.
   */
  applyApprovedMigrations(input: ProvisioningProviderInput & { readonly migrationPolicyId: string }): Promise<ProvisioningProviderOutcome>;
  /** Verification is read-only and may be retried with the same operationKey. */
  verify(input: ProvisioningProviderInput & { readonly migrationPolicyId: string }): Promise<ProvisioningProviderOutcome>;
}

export type { ProvisioningResourceStep };
