import type { TenantId } from './tenant.js';
import type { OpaqueSecretRef } from './secret-intent.js';

export interface TenantLifecycleRecord {
  readonly tenantId: TenantId;
  readonly archivedAt: string | null;
  readonly purgeEligibleAt: string | null;
  readonly archivedBy: string | null;
  readonly version: number;
}

export interface PurgeConfirmation {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly actorSubjectId: string;
  readonly actorSessionRef: string;
  readonly expectedTenantVersion: number;
  readonly expiresAt: string;
  readonly consumedWorkflowId: string | null;
}

export type PurgeWorkflowState = 'PENDING' | 'RUNNING' | 'BLOCKED_AUTH' | 'UNKNOWN' | 'FAILED' | 'COMPLETE';
export type PurgeWorkflowStep = 'CHECK_CHILDREN' | 'FREEZE' | 'MODULE_HOOKS' | 'DATA_CLEANUP' | 'SECRET_CLEANUP' | 'TOMBSTONE' | 'COMPLETE';

export interface TenantPurgeWorkflow {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly initiatorSubjectId: string;
  readonly initiatorSessionRef: string;
  readonly authorizedSubjectId: string;
  readonly confirmationId: string;
  readonly moduleHooks: readonly TenantPurgeModuleHook[];
  readonly expectedTenantVersion: number;
  readonly state: PurgeWorkflowState;
  readonly step: PurgeWorkflowStep;
  readonly resumeStep: PurgeWorkflowStep | null;
  readonly securityIntentId: string | null;
  readonly cursor: number;
  readonly attempt: number;
  readonly owner: string | null;
  readonly leaseUntil: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 固定注册的模块hook快照；创建job后不可由模块或调用方改写。 */
export interface TenantPurgeModuleHook {
  readonly id: string;
  readonly providerId: string;
}

export interface TenantPurgeStepReceipt {
  readonly workflowId: string;
  readonly stepKey: string;
  readonly operationKey: string;
  readonly providerId: string;
  readonly status: 'PENDING' | 'DISPATCHING' | 'CONFIRMED' | 'FAILED_NO_EFFECT' | 'UNKNOWN';
  readonly receiptReference: string | null;
  readonly version: number;
}

/** 数据清理目标由持久化控制面派生，调用方和provider配置不能伪造所有权。 */
export type TenantPurgeDataTarget =
  | { readonly mode: 'SHARED_TENANT_SCOPE' }
  | {
      readonly mode: 'OWNED_DEDICATED_RESOURCE';
      readonly provisioningWorkflowId: string;
      readonly planVersion: number;
      readonly providerId: string;
      readonly targetRef: string;
      readonly resourceRef: string;
      readonly receiptRef: string;
      readonly ownership: 'CREATED_BY_JOB';
    };

/** Purge-only opaque secret handles; values are delivered only to the registered cleanup provider. */
export interface TenantPurgeSecretTarget {
  readonly tenantId: TenantId;
  readonly references: readonly (
    | { readonly ownerKind: 'CONFIG_NODE' | 'THIRD_PARTY_MAPPING'; readonly ownerId: string; readonly ownerSlot: string; readonly secretRef: OpaqueSecretRef }
    | { readonly ownerKind: 'PROVISIONING_DATASOURCE_SOURCE'; readonly ownerId: string; readonly ownerSlot: string; readonly sourceProviderId: string; readonly secretRef: OpaqueSecretRef }
    | { readonly ownerKind: 'PROVISIONING_RUNTIME'; readonly ownerId: string; readonly ownerSlot: string; readonly sourceProviderId: string; readonly secretRef: OpaqueSecretRef }
  )[];
}

export interface CreateTenantPurgeWorkflow {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly initiatorSubjectId: string;
  readonly initiatorSessionRef: string;
  readonly authorizedSubjectId: string;
  readonly confirmationId: string;
  readonly moduleHooks: readonly TenantPurgeModuleHook[];
  readonly expectedTenantVersion: number;
  readonly requestId?: string;
  readonly createdAt: string;
}

export interface PurgeRequestOutcome {
  readonly status: 'CREATED' | 'REPLAYED';
  readonly workflowId: string;
  readonly tenantId: string;
  readonly expectedTenantVersion: number;
}

export interface TenantPurgeLease {
  readonly id: string;
  readonly owner: string;
  readonly attempt: number;
}

export type TenantPurgeProviderResult =
  | { readonly status: 'NOT_FOUND' }
  | { readonly status: 'CONFIRMED'; readonly receiptReference: string }
  | { readonly status: 'FAILED_NO_EFFECT' }
  | { readonly status: 'UNKNOWN' };

export type PurgeEffectOutcome =
  | { readonly status: 'CONFIRMED'; readonly receiptReference: string }
  | { readonly status: 'FAILED_NO_EFFECT' }
  | { readonly status: 'UNKNOWN' };

\n