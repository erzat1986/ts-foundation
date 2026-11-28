import type { TenantContext } from '../model/identity.js';
import type {
  ProvisioningExecutionLease,
  ProvisioningWorkflowClaim,
  ProvisioningWorkflowProgress,
  ProvisioningWorkflowStep,
} from '../model/provisioning-workflow.js';
import type { ProvisioningResource } from '../model/provisioning-resource.js';

export interface ProvisioningWorkflowRepository {
  claim(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<ProvisioningWorkflowClaim>;
  readForExecution(actor: TenantContext, lease: ProvisioningExecutionLease): Promise<ProvisioningWorkflowProgress>;
  checkpoint(actor: TenantContext, lease: ProvisioningExecutionLease, nextStep: ProvisioningWorkflowStep): Promise<void>;
}

/** 固定领域操作，不允许调用方传入步骤名或任意回调。 */
export interface ProvisioningWorkflowStepExecutor {
  createResource(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource>;
  reconcileCreate(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource>;
  adoptExisting(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource>;
  applyApprovedMigrations(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource>;
  verifyResource(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource>;
}

export interface ProvisioningWorkflowCompletion {
  complete(actor: TenantContext, workflowId: string, expectedPlanVersion: number, lease: ProvisioningExecutionLease):
    Promise<{ readonly status: 'COMPLETE' | 'REPLAYED' }>;
}
