import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { ProvisioningWorkflowRunner } from '../../packages/tenant-core/src/application/provisioning-workflow.js';
import type { ProvisioningPlan } from '../../packages/tenant-core/src/model/provisioning-plan.js';
import type { ProvisioningResource } from '../../packages/tenant-core/src/model/provisioning-resource.js';
import type { ProvisioningWorkflowRunResult, ProvisioningWorkflowSnapshot } from '../../packages/tenant-core/src/model/provisioning-workflow.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';

// These assignments must remain compile errors: COMPLETE is a terminal state, not an executable step.
// @ts-expect-error UNKNOWN cannot report a terminal COMPLETE step.
const impossibleUnknownResult: ProvisioningWorkflowRunResult = { status: 'UNKNOWN', step: 'COMPLETE' };
// @ts-expect-error A terminal workflow state must carry the COMPLETE cursor.
const impossibleCompleteSnapshot: ProvisioningWorkflowSnapshot = {
  id: 'workflow-a', tenantId: 'tenant-a', planVersion: 1, initiatorSubjectId: 'admin', authorizedSubjectId: 'admin',
  state: 'COMPLETE', step: 'VERIFY',
};
// COMPLETE is a durable cursor that can be resumed after authorization handoff.
const resumableCompletionSnapshot: ProvisioningWorkflowSnapshot = {
  id: 'workflow-b', tenantId: 'tenant-a', planVersion: 1, initiatorSubjectId: 'admin', authorizedSubjectId: 'admin',
  state: 'PENDING', step: 'COMPLETE',
};
void impossibleUnknownResult;
void impossibleCompleteSnapshot;
void resumableCompletionSnapshot;

const actor: TenantContext = {
  subjectId: 'admin', sessionRef: 'session-live', identityVersion: 2,
  verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'tenant-a',
};
const lease = { id: 'workflow-a', owner: 'worker-a', attempt: 1 } as const;
const plan: ProvisioningPlan = Object.freeze({
  tenantId: 'tenant-a', version: 4, targetKind: 'ADOPT_EXISTING', providerId: 'postgres',
  targetRef: 'profile-a', migrationPolicyId: 'schema-v3',
  routes: Object.freeze([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]),
  createdAt: '2026-01-01T00:00:00.000Z',
});

function resource(step: ProvisioningResource['step'], status: ProvisioningResource['status']): ProvisioningResource {
  return {
    workflowId: 'workflow-a', tenantId: 'tenant-a', planVersion: 4, step, attempt: 1, sequence: 1,
    operationKey: 'workflow-a:4:step:1', providerId: 'postgres', targetRef: 'profile-a',
    targetKind: 'ADOPT_EXISTING', status, outcome: status === 'FAILED' ? 'FAILED_NO_EFFECT' : status === 'VERIFIED' ? 'CONFIRMED' : null,
    resourceRef: status === 'CREATE_UNKNOWN' ? null : 'database-a',
    ownership: 'ADOPTED_EXTERNAL', receiptRef: 'receipt-a', runtimeSecretRef: 'secretref-a',
    proof: {}, version: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function setup(step: 'CREATE' | 'ADOPT' | 'MIGRATE' | 'VERIFY' | 'COMPLETE', latest: ProvisioningResource | null = null,
  overrides: { applyApprovedMigrations?: (_actor: TenantContext, _workflowId: string, _lease: typeof lease) => Promise<ProvisioningResource> } = {}) {
  const calls: string[] = [];
  const fixturePlan = Object.freeze({ ...plan, targetKind: step === 'CREATE' ? 'CREATE_NEW' as const : 'ADOPT_EXISTING' as const });
  let currentStep = step;
  let currentResource = latest;
  const workflow = () => ({
    id: 'workflow-a', tenantId: 'tenant-a', planVersion: 4, initiatorSubjectId: 'admin',
    authorizedSubjectId: 'admin', state: 'RUNNING' as const, step: currentStep,
  });
  const workflows = {
    async claim(_actor: TenantContext, workflowId: string, owner: string, leaseMs: number) {
      assert.equal(workflowId, 'workflow-a');
      assert.equal(owner, 'worker-a');
      assert.equal(leaseMs, 30_000);
      return { status: 'CLAIMED' as const, workflow: workflow(), lease };
    },
    async readForExecution(_actor: TenantContext, gotLease: typeof lease) {
      assert.deepEqual(gotLease, lease);
      calls.push('read');
      return { workflow: workflow(), plan: fixturePlan, latestResource: currentResource };
    },
    async checkpoint(_actor: TenantContext, gotLease: typeof lease, nextStep: typeof currentStep) {
      assert.deepEqual(gotLease, lease);
      calls.push(`checkpoint:${nextStep}`);
      currentStep = nextStep;
    },
  };
  const resources = {
    async createResource(_actor: TenantContext, workflowId: string, gotLease: typeof lease) {
      calls.push(`create:${workflowId}:${gotLease.id}`);
      currentResource = resource('CREATE', 'CREATE_UNKNOWN');
      return currentResource;
    },
    async reconcileCreate(_actor: TenantContext, workflowId: string, gotLease: typeof lease) {
      calls.push(`reconcile:${workflowId}:${gotLease.id}`);
      currentResource = resource('CREATE', 'CREATE_UNKNOWN');
      return currentResource;
    },
    async adoptExisting(_actor: TenantContext, workflowId: string, gotLease: typeof lease) {
      calls.push(`adopt:${workflowId}:${gotLease.id}`);
      currentResource = resource('ADOPT', 'ADOPTED_EXTERNAL');
      return currentResource;
    },
    async applyApprovedMigrations(_actor: TenantContext, workflowId: string, gotLease: typeof lease) {
      calls.push(`migrate:${workflowId}:${gotLease.id}`);
      currentResource = resource('MIGRATE', 'MIGRATED');
      return currentResource;
    },
    async verifyResource(_actor: TenantContext, workflowId: string, gotLease: typeof lease) {
      calls.push(`verify:${workflowId}:${gotLease.id}`);
      currentResource = resource('VERIFY', 'VERIFIED');
      return currentResource;
    },
    ...overrides,
  };
  const completion = {
    async complete(_actor: TenantContext, workflowId: string, version: number, gotLease: typeof lease) {
      calls.push(`complete:${workflowId}:${version}:${gotLease.id}`);
      return { status: 'COMPLETE' as const };
    },
  };
  const runner = new ProvisioningWorkflowRunner({ workflows, resources, completion, leaseMs: 30_000 });
  return { runner, calls };
}

test('runner executes at most one deterministic provisioning step per call', async () => {
  const s = setup('ADOPT');
  const result = await s.runner.runNext(actor, 'workflow-a', 'worker-a');

  assert.deepEqual(result, { status: 'STEP_COMPLETED', step: 'ADOPT' });
  assert.deepEqual(s.calls, ['read', 'adopt:workflow-a:workflow-a', 'checkpoint:MIGRATE']);
});

test('runner stops after unknown and never dispatches a later step', async () => {
  const s = setup('CREATE');
  const result = await s.runner.runNext(actor, 'workflow-a', 'worker-a');

  assert.deepEqual(result, { status: 'UNKNOWN', step: 'CREATE' });
  assert.deepEqual(s.calls, ['read', 'create:workflow-a:workflow-a']);
});

test('runner returns a durable no-effect failure without checkpointing the workflow', async () => {
  let migrationCalls = 0;
  const s = setup('MIGRATE', resource('ADOPT', 'ADOPTED_EXTERNAL'), {
    async applyApprovedMigrations() { migrationCalls += 1; return resource('MIGRATE', 'FAILED'); },
  });

  const result = await s.runner.runNext(actor, 'workflow-a', 'worker-a');

  assert.deepEqual(result, { status: 'FAILED', step: 'MIGRATE' });
  assert.equal(migrationCalls, 1);
  assert.deepEqual(s.calls, ['read']);
});

test('runner only completes after verified resource', async () => {
  const s = setup('VERIFY', resource('MIGRATE', 'MIGRATED'));
  const verify = await s.runner.runNext(actor, 'workflow-a', 'worker-a');
  assert.deepEqual(verify, { status: 'STEP_COMPLETED', step: 'VERIFY' });
  assert.deepEqual(s.calls, ['read', 'verify:workflow-a:workflow-a', 'checkpoint:COMPLETE']);

  const complete = await s.runner.runNext(actor, 'workflow-a', 'worker-a');
  assert.deepEqual(complete, { status: 'COMPLETE' });
  assert.deepEqual(s.calls.slice(-2), ['read', 'complete:workflow-a:4:workflow-a']);
});

test('runner rejects non-string and noncanonical workflow and worker identifiers before claim', async () => {
  const s = setup('CREATE');
  const invalidInput = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';
  await assert.rejects(s.runner.runNext(actor, undefined as never, 'worker-a'), invalidInput);
  await assert.rejects(s.runner.runNext(actor, 'workflow-a', 7 as never), invalidInput);
  await assert.rejects(s.runner.runNext(actor, ' workflow-a ', 'worker-a'), invalidInput);
  assert.deepEqual(s.calls, []);
});

test('runner advances from a durable confirmed step after a crash without calling the provider again', async () => {
  for (const [step, status, nextStep] of [
    ['CREATE', 'RESOURCE_CONFIRMED', 'MIGRATE'],
    ['ADOPT', 'ADOPTED_EXTERNAL', 'MIGRATE'],
    ['MIGRATE', 'MIGRATED', 'VERIFY'],
    ['VERIFY', 'VERIFIED', 'COMPLETE'],
  ] as const) {
    const s = setup(step, resource(step, status));
    const result = await s.runner.runNext(actor, 'workflow-a', 'worker-a');
    assert.deepEqual(result, { status: 'STEP_COMPLETED', step });
    assert.deepEqual(s.calls, ['read', `checkpoint:${nextStep}`]);
  }
});
