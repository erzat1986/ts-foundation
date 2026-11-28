import type { ProvisioningTargetKind } from './provisioning-plan.js';
import type { JsonValue } from './config.js';

export type ProvisioningResourceStep = 'CREATE' | 'ADOPT' | 'MIGRATE' | 'VERIFY';
export type ProvisioningResourceStatus = 'PENDING' | 'CREATE_UNKNOWN' | 'RESOURCE_CONFIRMED' | 'ADOPTED_EXTERNAL' | 'MIGRATING' | 'MIGRATED' | 'VERIFYING' | 'VERIFIED' | 'UNKNOWN' | 'FAILED';
export type ProvisioningResourceOutcome = 'CONFIRMED' | 'FAILED_NO_EFFECT' | 'UNKNOWN';
export type ProvisioningOwnership = 'CREATED_BY_JOB' | 'ADOPTED_EXTERNAL';

/** Durable step evidence. It intentionally contains no endpoint or credential material. */
export interface ProvisioningResource {
  readonly workflowId: string;
  readonly tenantId: string;
  readonly planVersion: number;
  readonly step: ProvisioningResourceStep;
  readonly attempt: number;
  readonly sequence: number;
  readonly operationKey: string;
  readonly providerId: string;
  readonly targetRef: string;
  readonly targetKind: ProvisioningTargetKind;
  readonly status: ProvisioningResourceStatus;
  readonly outcome: ProvisioningResourceOutcome | null;
  readonly resourceRef: string | null;
  readonly ownership: ProvisioningOwnership | null;
  readonly receiptRef: string | null;
  readonly runtimeSecretRef: string | null;
  readonly proof: JsonValue;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}
