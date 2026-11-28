import { ProvisioningWorkflowRunner, TenantError } from '@ts-foundation/tenant-core';
import type { Clock, IdentityRevalidator, ProvisioningResource, ProvisioningResourceProvider, ProvisioningWorkflowClaim, ProvisioningWorkflowRunResult, TenantContext } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgProvisioningCompletionService } from './provisioning-completion-service.js';
import { PgProvisioningResourceUnitOfWork } from './provisioning-resource-unit-of-work.js';
import { PgProvisioningWorkflowClaimRepository } from './provisioning-workflow-service.js';
import { ProvisioningResourceService } from '@ts-foundation/tenant-core';
import { PgUnitOfWork } from './uow.js';

export interface PgProvisioningWorkflowServiceOptions {
  readonly provider: ProvisioningResourceProvider;
  readonly clock: Clock;
  readonly nextId: () => string;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly leaseMs?: number;
  readonly lockTimeoutMs?: number;
}

export type ProvisioningEvidenceReconcileResult =
  | { readonly status: 'RECONCILED'; readonly resource: ProvisioningResource }
  | Extract<ProvisioningWorkflowClaim, { readonly status: 'BUSY' | 'BLOCKED_AUTH' | 'COMPLETE' }>;

/** 固定工作流入口；PG仓储、UOW与任意step选择均留在包内部。 */
export class PgProvisioningWorkflowService {
  private readonly runner: ProvisioningWorkflowRunner;
  private readonly workflows: PgProvisioningWorkflowClaimRepository;
  private readonly resources: ProvisioningResourceService;
  private readonly leaseMs: number;

  constructor(pool: Pool, options: PgProvisioningWorkflowServiceOptions) {
    const leaseMs = options.leaseMs ?? 30_000;
    this.leaseMs = leaseMs;
    const workflows = new PgProvisioningWorkflowClaimRepository(pool, {
      ...(options.identityRevalidator ? { identityRevalidator: options.identityRevalidator } : {}),
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    });
    const uow = new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs);
    this.workflows = workflows;
    const resources = new ProvisioningResourceService({
      uow: new PgProvisioningResourceUnitOfWork(uow), provider: options.provider,
      clock: options.clock, nextId: options.nextId,
    });
    this.resources = resources;
    const completion = new PgProvisioningCompletionService(pool, {
      ...(options.identityRevalidator ? { identityRevalidator: options.identityRevalidator } : {}),
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    });
    this.runner = new ProvisioningWorkflowRunner({ workflows, resources, completion, leaseMs });
  }

  runNext(actor: TenantContext, workflowId: string, workerId: string): Promise<ProvisioningWorkflowRunResult> {
    return this.runner.runNext(actor, workflowId, workerId);
  }

  async reconcileCreateWithEvidence(actor: TenantContext, workflowId: string, workerId: string,
    evidenceRef: string): Promise<ProvisioningEvidenceReconcileResult> {
    const claim = await this.workflows.claim(actor, workflowId, workerId, this.leaseMs);
    if (claim.status !== 'CLAIMED') return claim;
    const progress = await this.workflows.readForExecution(actor, claim.lease);
    if (progress.workflow.id !== workflowId || progress.workflow.step !== 'CREATE' || progress.plan.targetKind !== 'CREATE_NEW') {
      throw new TenantError('CONFLICT');
    }
    const resource = await this.resources.reconcileCreateWithEvidence(actor, workflowId, claim.lease, evidenceRef);
    return { status: 'RECONCILED', resource };
  }
}
