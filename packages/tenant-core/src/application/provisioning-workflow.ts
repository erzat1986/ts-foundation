import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { ProvisioningResource, ProvisioningResourceStatus } from '../model/provisioning-resource.js';
import type { ProvisioningExecutionLease, ProvisioningWorkflowRunResult, ProvisioningWorkflowStep } from '../model/provisioning-workflow.js';
import type { ProvisioningWorkflowCompletion, ProvisioningWorkflowRepository, ProvisioningWorkflowStepExecutor } from '../ports/provisioning-workflow.js';

export interface ProvisioningWorkflowRunnerOptions {
  readonly workflows: ProvisioningWorkflowRepository;
  readonly resources: ProvisioningWorkflowStepExecutor;
  readonly completion: ProvisioningWorkflowCompletion;
  readonly leaseMs: number;
}

export class ProvisioningWorkflowRunner {
  constructor(private readonly options: ProvisioningWorkflowRunnerOptions) {
    if (!options || !Number.isSafeInteger(options.leaseMs) || options.leaseMs <= 0) throw new TenantError('INVALID_INPUT');
  }

  async runNext(actor: TenantContext, workflowId: string, workerId: string): Promise<ProvisioningWorkflowRunResult> {
    actor = snapshotActorContext(actor);
    if (!isSafeIdentifier(workflowId) || !isSafeIdentifier(workerId)) throw new TenantError('INVALID_INPUT');
    const claim = await this.options.workflows.claim(actor, workflowId, workerId, this.options.leaseMs);
    if (claim.status !== 'CLAIMED') return claim;

    const { workflow, plan, latestResource } = await this.options.workflows.readForExecution(actor, claim.lease);
    if (workflow.id !== workflowId || workflow.state !== 'RUNNING') throw new TenantError('CONFLICT');
    if (workflow.step === 'COMPLETE') {
      if (latestResource?.status !== 'VERIFIED') throw new TenantError('CONFLICT');
      await this.options.completion.complete(actor, workflow.id, workflow.planVersion, claim.lease);
      return { status: 'COMPLETE' };
    }

    const migrationPrerequisiteSatisfied = latestResource !== null
      && (['RESOURCE_CONFIRMED', 'ADOPTED_EXTERNAL'].includes(latestResource.status)
        || latestResource.step === 'MIGRATE' && (['MIGRATING', 'MIGRATED', 'UNKNOWN'].includes(latestResource.status)
          || latestResource.status === 'FAILED' && latestResource.outcome === 'FAILED_NO_EFFECT'));
    if (workflow.step === 'MIGRATE' && !migrationPrerequisiteSatisfied) throw new TenantError('CONFLICT');
    const verificationPrerequisiteSatisfied = latestResource?.status === 'MIGRATED'
      || latestResource?.step === 'VERIFY' && (['VERIFYING', 'VERIFIED', 'UNKNOWN'].includes(latestResource.status)
        || latestResource.status === 'FAILED' && latestResource.outcome === 'FAILED_NO_EFFECT');
    if (workflow.step === 'VERIFY' && !verificationPrerequisiteSatisfied) throw new TenantError('CONFLICT');

    // A process may stop after the resource CAS commits but before the cursor checkpoint.
    // The durable terminal result is enough to advance the cursor; replaying the provider
    // would repeat an already-confirmed external effect.
    if (latestResource?.step === workflow.step && isStepAlreadyConfirmed(workflow.step, latestResource.status)) {
      await this.options.workflows.checkpoint(actor, claim.lease, nextStepFor(workflow.step, latestResource.status));
      return { status: 'STEP_COMPLETED', step: workflow.step };
    }

    const result = await this.executeStep(actor, workflow.id, workflow.step, latestResource, claim.lease, plan.targetKind);
    if (isUnknown(result.status)) return { status: 'UNKNOWN', step: workflow.step };
    if (result.status === 'FAILED' && result.outcome === 'FAILED_NO_EFFECT') return { status: 'FAILED', step: workflow.step };

    const nextStep = nextStepFor(workflow.step, result.status);
    await this.options.workflows.checkpoint(actor, claim.lease, nextStep);
    return { status: 'STEP_COMPLETED', step: workflow.step };
  }

  private executeStep(
    actor: TenantContext,
    workflowId: string,
    step: Exclude<ProvisioningWorkflowStep, 'COMPLETE'>,
    latest: ProvisioningResource | null,
    lease: ProvisioningExecutionLease,
    targetKind: 'CREATE_NEW' | 'ADOPT_EXISTING',
  ): Promise<ProvisioningResource> {
    switch (step) {
      case 'CREATE':
        if (targetKind !== 'CREATE_NEW') throw new TenantError('CONFLICT');
        return latest?.step === 'CREATE' && isUnknown(latest.status)
          ? this.options.resources.reconcileCreate(actor, workflowId, lease)
          : this.options.resources.createResource(actor, workflowId, lease);
      case 'ADOPT':
        if (targetKind !== 'ADOPT_EXISTING') throw new TenantError('CONFLICT');
        return this.options.resources.adoptExisting(actor, workflowId, lease);
      case 'MIGRATE':
        return this.options.resources.applyApprovedMigrations(actor, workflowId, lease);
      case 'VERIFY':
        return this.options.resources.verifyResource(actor, workflowId, lease);
    }
  }
}

function isUnknown(status: ProvisioningResourceStatus): boolean {
  return status === 'UNKNOWN' || status === 'CREATE_UNKNOWN';
}

function isStepAlreadyConfirmed(step: Exclude<ProvisioningWorkflowStep, 'COMPLETE'>, status: ProvisioningResourceStatus): boolean {
  const confirmed: Record<Exclude<ProvisioningWorkflowStep, 'COMPLETE'>, ProvisioningResourceStatus> = {
    CREATE: 'RESOURCE_CONFIRMED', ADOPT: 'ADOPTED_EXTERNAL', MIGRATE: 'MIGRATED', VERIFY: 'VERIFIED',
  };
  return status === confirmed[step];
}

function nextStepFor(step: Exclude<ProvisioningWorkflowStep, 'COMPLETE'>, status: ProvisioningResourceStatus): ProvisioningWorkflowStep {
  const expected: Record<Exclude<ProvisioningWorkflowStep, 'COMPLETE'>, ProvisioningResourceStatus> = {
    CREATE: 'RESOURCE_CONFIRMED', ADOPT: 'ADOPTED_EXTERNAL', MIGRATE: 'MIGRATED', VERIFY: 'VERIFIED',
  };
  if (status !== expected[step]) throw new TenantError('CONFLICT');
  switch (step) {
    case 'CREATE':
    case 'ADOPT': return 'MIGRATE';
    case 'MIGRATE': return 'VERIFY';
    case 'VERIFY': return 'COMPLETE';
  }
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
}
