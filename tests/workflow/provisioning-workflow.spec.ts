import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { ProvisioningPlan } from '../../packages/tenant-core/src/model/provisioning-plan.js';
import type { ProvisioningResource } from '../../packages/tenant-core/src/model/provisioning-resource.js';
import type { ProvisioningWorkflowStep } from '../../packages/tenant-core/src/model/provisioning-workflow.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { ProvisioningWorkflowRunnerOptions } from '../../packages/tenant-core/src/application/provisioning-workflow.js';
import { ProvisioningWorkflowRunner } from '../../packages/tenant-core/src/application/provisioning-workflow.js';

const actor: TenantContext = {
  subjectId: 'admin', sessionRef: 'session-live', identityVersion: 1,
  verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'tenant-a',
};
const lease = { id: 'workflow-a', owner: 'worker-a', attempt: 1 } as const;
const plan: ProvisioningPlan = Object.freeze({
  tenantId: 'tenant-a', version: 3, targetKind: 'CREATE_NEW', providerId: 'postgres', targetRef: 'profile-a',
  migrationPolicyId: 'schema-v3', routes: Object.freeze([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]),
  createdAt: '2026-01-01T00:00:00.000Z',
});

function resource(step: ProvisioningResource['step'], status: ProvisioningResource['status']): ProvisioningResource {
  return {
    workflowId: 'workflow-a', tenantId: 'tenant-a', planVersion: 3, step, attempt: 1, sequence: 1,
    operationKey: `workflow-a:3:${step}:1`, providerId: 'postgres', targetRef: 'profile-a', targetKind: 'CREATE_NEW',
    status, outcome: status === 'CREATE_UNKNOWN' || status === 'UNKNOWN' ? 'UNKNOWN' : 'CONFIRMED',
    resourceRef: ['CREATE_UNKNOWN', 'UNKNOWN'].includes(status) ? null : 'database-a',
    ownership: 'CREATED_BY_JOB', receiptRef: null, runtimeSecretRef: 'secretref-a', proof: {}, version: 1,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function setup(initialStep: ProvisioningWorkflowStep = 'CREATE', latestResource: ProvisioningResource | null = null) {
  const calls: string[] = [];
  let step = initialStep;
  let latest = latestResource;
  const options: ProvisioningWorkflowRunnerOptions = {
    leaseMs: 30_000,
    workflows: {
      async claim(_actor, workflowId, owner, leaseMs) {
        assert.equal(workflowId, 'workflow-a'); assert.equal(owner, 'worker-a'); assert.equal(leaseMs, 30_000);
        return { status: 'CLAIMED', lease, workflow: { id: workflowId, tenantId: 'tenant-a', planVersion: 3,
          initiatorSubjectId: 'admin', authorizedSubjectId: 'admin', state: 'RUNNING', step } };
      },
      async readForExecution() { calls.push('read'); return { workflow: { id: 'workflow-a', tenantId: 'tenant-a', planVersion: 3,
        initiatorSubjectId: 'admin', authorizedSubjectId: 'admin', state: 'RUNNING', step }, plan, latestResource: latest }; },
      async checkpoint(_actor, _lease, nextStep) { calls.push(`checkpoint:${nextStep}`); step = nextStep; },
    },
    resources: {
      async createResource() { calls.push('create'); latest = resource('CREATE', 'CREATE_UNKNOWN'); return latest; },
      async reconcileCreate() { calls.push('lookup'); latest = resource('CREATE', 'RESOURCE_CONFIRMED'); return latest; },
      async adoptExisting() { calls.push('adopt'); latest = resource('ADOPT', 'ADOPTED_EXTERNAL'); return latest; },
      async applyApprovedMigrations(_actor, _workflowId, receivedLease) {
        calls.push(`migrate:${plan.version}:${plan.migrationPolicyId}:${receivedLease.attempt}`);
        latest = resource('MIGRATE', 'MIGRATED'); return latest;
      },
      async verifyResource() { calls.push('verify'); latest = resource('VERIFY', 'VERIFIED'); return latest; },
    },
    completion: { async complete() { calls.push('complete'); return { status: 'COMPLETE' }; } },
  };
  return { runner: new ProvisioningWorkflowRunner(options), options, calls, get latest() { return latest; } };
}

test('runner resumes from resource ledger after process restart', async () => {
  const s = setup('CREATE');
  assert.deepEqual(await s.runner.runNext(actor, 'workflow-a', 'worker-a'), { status: 'UNKNOWN', step: 'CREATE' });
  const restarted = new ProvisioningWorkflowRunner(s.options);
  assert.deepEqual(await restarted.runNext(actor, 'workflow-a', 'worker-a'), { status: 'STEP_COMPLETED', step: 'CREATE' });
  assert.deepEqual(s.calls, ['read', 'create', 'read', 'lookup', 'checkpoint:MIGRATE']);
});

test('CREATE_UNKNOWN resumes through lookup without another create', async () => {
  const s = setup('CREATE', resource('CREATE', 'CREATE_UNKNOWN'));
  assert.deepEqual(await s.runner.runNext(actor, 'workflow-a', 'worker-a'), { status: 'STEP_COMPLETED', step: 'CREATE' });
  assert.deepEqual(s.calls, ['read', 'lookup', 'checkpoint:MIGRATE']);
});

test('MIGRATE and VERIFY cannot be skipped or run before prerequisites', async () => {
  const migrateEarly = setup('MIGRATE');
  await assert.rejects(migrateEarly.runner.runNext(actor, 'workflow-a', 'worker-a'), (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  const verifyEarly = setup('VERIFY', resource('CREATE', 'RESOURCE_CONFIRMED'));
  await assert.rejects(verifyEarly.runner.runNext(actor, 'workflow-a', 'worker-a'), (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.deepEqual(migrateEarly.calls, ['read']);
  assert.deepEqual(verifyEarly.calls, ['read']);
});

test('runner returns BLOCKED_AUTH and does not dispatch provider step', async () => {
  const s = setup();
  const workflows = { ...s.options.workflows,
    async claim() { return { status: 'BLOCKED_AUTH' as const }; } };
  const runner = new ProvisioningWorkflowRunner({ ...s.options, workflows });
  assert.deepEqual(await runner.runNext(actor, 'workflow-a', 'worker-a'), { status: 'BLOCKED_AUTH' });
  assert.deepEqual(s.calls, []);
});
