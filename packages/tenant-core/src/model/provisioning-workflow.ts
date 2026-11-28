import type { ProvisioningPlan } from './provisioning-plan.js';
import type { ProvisioningResource } from './provisioning-resource.js';

export interface ProvisioningExecutionLease {
  readonly id: string;
  readonly owner: string;
  readonly attempt: number;
}

export type ProvisioningWorkflowStep = 'CREATE' | 'ADOPT' | 'MIGRATE' | 'VERIFY' | 'COMPLETE';
export type ProvisioningWorkflowState = 'PENDING' | 'RUNNING' | 'BLOCKED_AUTH' | 'COMPLETE';

export type ProvisioningWorkflowRunResult =
  | { readonly status: 'STEP_COMPLETED'; readonly step: Exclude<ProvisioningWorkflowStep, 'COMPLETE'> }
  | { readonly status: 'UNKNOWN'; readonly step: Exclude<ProvisioningWorkflowStep, 'COMPLETE'> }
  | { readonly status: 'FAILED'; readonly step: Exclude<ProvisioningWorkflowStep, 'COMPLETE'> }
  | { readonly status: 'BLOCKED_AUTH' }
  | { readonly status: 'BUSY' }
  | { readonly status: 'COMPLETE' };

interface ProvisioningWorkflowSnapshotBase {
  readonly id: string;
  readonly tenantId: string;
  readonly planVersion: number;
  readonly initiatorSubjectId: string;
  readonly authorizedSubjectId: string | null;
}

/**
 * A COMPLETE cursor can be pending/running/blocked while the separately authorized
 * completion transaction is resumed. Only the terminal state requires that cursor.
 */
export type ProvisioningWorkflowSnapshot = ProvisioningWorkflowSnapshotBase & (
  | { readonly state: 'COMPLETE'; readonly step: 'COMPLETE' }
  | { readonly state: Exclude<ProvisioningWorkflowState, 'COMPLETE'>; readonly step: ProvisioningWorkflowStep }
);

export type ProvisioningWorkflowClaim =
  | { readonly status: 'CLAIMED'; readonly workflow: ProvisioningWorkflowSnapshot; readonly lease: ProvisioningExecutionLease }
  | { readonly status: 'BUSY' | 'BLOCKED_AUTH' | 'COMPLETE' };

export interface ProvisioningWorkflowProgress {
  readonly workflow: ProvisioningWorkflowSnapshot;
  readonly plan: ProvisioningPlan;
  readonly latestResource: ProvisioningResource | null;
}
