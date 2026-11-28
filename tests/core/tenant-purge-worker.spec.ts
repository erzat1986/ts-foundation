import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantPurgeWorkflowWorker } from '../../packages/tenant-core/src/application/tenant-purge-worker.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { TenantPurgeDataTarget, TenantPurgeLease, TenantPurgeSecretTarget, TenantPurgeStepReceipt, TenantPurgeWorkflow } from '../../packages/tenant-core/src/model/tenant-lifecycle.js';
import type { OpaqueSecretRef } from '../../packages/tenant-core/src/model/secret-intent.js';
import type { TenantPurgeProviders } from '../../packages/tenant-core/src/ports/tenant-lifecycle.js';

type AssertFalse<T extends false> = T;
type PlainStringIsNotAnOpaqueSecretRef = AssertFalse<string extends OpaqueSecretRef ? true : false>;

const actor: TenantContext = { subjectId: 'operator-a', sessionRef: 'session-a', identityVersion: 1,
  verifiedAt: '2026-11-20T00:00:00.000Z', selectedTenantId: 'tenant-a' };
const lease: TenantPurgeLease = { id: 'purge-a', owner: 'worker-a', attempt: 1 };
const workflow: TenantPurgeWorkflow = { id: 'purge-a', tenantId: 'tenant-a', initiatorSubjectId: 'operator-a',
  initiatorSessionRef: 'session-a', authorizedSubjectId: 'operator-a', confirmationId: 'confirm-a',
  moduleHooks: [{ id: 'billing-cleanup', providerId: 'billing' }], expectedTenantVersion: 3,
  state: 'RUNNING', step: 'MODULE_HOOKS', resumeStep: null, securityIntentId: 'intent-a', cursor: 0,
  attempt: 1, owner: 'worker-a', leaseUntil: '2026-11-20T00:05:00.000Z', version: 4,
  createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z' };

function setup(outcomes: readonly ('CONFIRMED' | 'UNKNOWN' | 'FAILED_NO_EFFECT')[], snapshot = workflow,
  cleanupTarget: TenantPurgeDataTarget = { mode: 'SHARED_TENANT_SCOPE' },
  secretCleanupTarget: TenantPurgeSecretTarget = { tenantId: 'tenant-a', references: [] },
  existingReceipt: TenantPurgeStepReceipt | null = null) {
  let current = snapshot;
  let receipt: TenantPurgeStepReceipt | null = existingReceipt;
  let dataTarget: TenantPurgeDataTarget | null = null;
  let observedSecretTarget: TenantPurgeSecretTarget | null = null;
  const calls: string[] = [];
  let outcomeIndex = 0;
  const providers: TenantPurgeProviders = {
    moduleHooks: {
      async lookup(_actor: TenantContext, _job: TenantPurgeWorkflow, stepKey: string, operationKey: string, providerId: string, gotLease: TenantPurgeLease) {
        assert.equal(stepKey, 'hook:billing-cleanup'); assert.equal(operationKey, 'tenant-purge:purge-a:hook:billing-cleanup');
        assert.equal(providerId, 'billing'); assert.deepEqual(gotLease, lease); calls.push('lookup');
        return { status: 'NOT_FOUND' as const };
      },
      async execute(_actor: TenantContext, _job: TenantPurgeWorkflow, stepKey: string, operationKey: string, providerId: string, gotLease: TenantPurgeLease) {
        assert.equal(stepKey, 'hook:billing-cleanup'); assert.equal(operationKey, 'tenant-purge:purge-a:hook:billing-cleanup');
        assert.equal(providerId, 'billing'); assert.deepEqual(gotLease, lease); calls.push('execute');
        const status = outcomes[outcomeIndex++] ?? 'CONFIRMED';
        return status === 'CONFIRMED' ? { status, receiptReference: 'provider-receipt-a' } : { status };
      },
    },
    dataCleanup: {
      async lookup(_actor: TenantContext, _job: TenantPurgeWorkflow, target: TenantPurgeDataTarget) {
        dataTarget = target; return { status: 'NOT_FOUND' as const };
      },
      async execute(_actor: TenantContext, _job: TenantPurgeWorkflow, target: TenantPurgeDataTarget) {
        dataTarget = target; return { status: 'CONFIRMED' as const, receiptReference: 'data-a' };
      },
    },
    secretCleanup: {
      async lookup(_actor: TenantContext, _job: TenantPurgeWorkflow, _step: string, _op: string, _provider: string, _lease: TenantPurgeLease, target: TenantPurgeSecretTarget) {
        observedSecretTarget = target; return { status: 'NOT_FOUND' as const };
      },
      async execute(_actor: TenantContext, _job: TenantPurgeWorkflow, _step: string, _op: string, _provider: string, _lease: TenantPurgeLease, target: TenantPurgeSecretTarget) {
        observedSecretTarget = target; return { status: 'CONFIRMED' as const, receiptReference: 'secret-a' };
      },
    },
    dataProviderId: 'data-provider', secretProviderId: 'secret-provider',
  };
  const repository = {
    async claim() { return lease; },
    async resumeUnknown() { return lease; }, async retryFailed() { return lease; }, async resumeBlockedAuth() { return lease; },
    async loadForExecution(gotActor: TenantContext, gotLease: TenantPurgeLease) { assert.equal(gotActor.subjectId, actor.subjectId); assert.deepEqual(gotLease, lease); return current; },
    async getDataCleanupTarget(gotActor: TenantContext, gotLease: TenantPurgeLease) {
      assert.equal(gotActor.subjectId, actor.subjectId); assert.deepEqual(gotLease, lease);
      return cleanupTarget;
    },
    async getSecretCleanupTarget(gotActor: TenantContext, gotLease: TenantPurgeLease) {
      assert.equal(gotActor.subjectId, actor.subjectId); assert.deepEqual(gotLease, lease); return secretCleanupTarget;
    },
    async getReceipt() { return receipt; },
    async createReceipt(_actor: TenantContext, _lease: TenantPurgeLease, next: TenantPurgeStepReceipt) { receipt = next; calls.push('receipt-pending'); },
    async beginEffect(_actor: TenantContext, _lease: TenantPurgeLease, _stepKey: string, _workflowVersion: number, receiptVersion: number) {
      assert.equal(receipt?.status, 'PENDING'); assert.equal(receipt?.version, receiptVersion);
      receipt = { ...receipt!, status: 'DISPATCHING', version: receipt!.version + 1 };
      calls.push('dispatching'); return receipt;
    },
    async confirmAndAdvance(_actor: TenantContext, _lease: TenantPurgeLease, _stepKey: string, version: number, receiptVersion: number, reference: string, step: TenantPurgeWorkflow['step'], cursor: number) {
      assert.equal(version, current.version); assert.equal(receiptVersion, receipt?.version);
      const expectedReference = current.step === 'DATA_CLEANUP' ? 'data-a' : current.step === 'SECRET_CLEANUP' ? 'secret-a' : 'provider-receipt-a';
      assert.equal(reference, expectedReference);
      receipt = { ...receipt!, status: 'CONFIRMED', receiptReference: reference, version: receipt!.version + 1 };
      current = { ...current, step, cursor, version: current.version + 1 }; calls.push(`advance:${step}:${cursor}`);
    },
    async advanceStep() {},
    async markEffect(_actor: TenantContext, _lease: TenantPurgeLease, version: number, receiptVersion: number, status: 'FAILED_NO_EFFECT' | 'UNKNOWN') {
      assert.equal(version, current.version); assert.equal(receiptVersion, receipt?.version);
      receipt = { ...receipt!, status, version: receipt!.version + 1 };
      current = { ...current, state: status === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED', resumeStep: current.step, version: current.version + 1 };
      calls.push(`mark:${status}`);
    },
  };
  return { worker: new TenantPurgeWorkflowWorker({ repository, providers }), providers, calls,
    observedSecretTarget: () => observedSecretTarget,
    current: () => current, receipt: () => receipt, dataTarget: () => dataTarget };
}

test('purge hook uses a stable operation key and advances exactly one persisted step', async () => {
  const state = setup(['CONFIRMED']);
  assert.equal(await state.worker.runOneStep(actor, lease), 'STEP_COMPLETED');
  assert.deepEqual(state.calls, ['receipt-pending', 'dispatching', 'execute', 'advance:DATA_CLEANUP:0']);
  assert.equal(state.current().cursor, 0);
  assert.equal(state.receipt()?.status, 'CONFIRMED');
});

test('recovered unknown receipt with NOT_FOUND is not dispatched again', async () => {
  const priorReceipt: TenantPurgeStepReceipt = { workflowId: workflow.id, stepKey: 'hook:billing-cleanup',
    operationKey: 'tenant-purge:purge-a:hook:billing-cleanup', providerId: 'billing', status: 'UNKNOWN',
    receiptReference: null, version: 2 };
  const state = setup([], workflow, { mode: 'SHARED_TENANT_SCOPE' }, { tenantId: 'tenant-a', references: [] }, priorReceipt);
  assert.equal(await state.worker.runOneStep(actor, lease), 'UNKNOWN');
  assert.deepEqual(state.calls, ['lookup', 'mark:UNKNOWN']);
  assert.equal(state.receipt()?.status, 'UNKNOWN');
});

test('unknown provider outcome is persisted and never retried in the same call', async () => {
  const state = setup(['UNKNOWN']);
  assert.equal(await state.worker.runOneStep(actor, lease), 'UNKNOWN');
  assert.deepEqual(state.calls, ['receipt-pending', 'dispatching', 'execute', 'mark:UNKNOWN']);
  assert.equal(state.current().state, 'UNKNOWN');
  assert.equal(state.receipt()?.status, 'UNKNOWN');
});

test('confirmed hook advances cursor to the next snapshotted hook only', async () => {
  const twoHooks = { ...workflow, moduleHooks: [...workflow.moduleHooks, { id: 'crm-cleanup', providerId: 'crm' }] };
  const state = setup(['CONFIRMED'],twoHooks);
  const repository = {
    claim: async () => lease, resumeUnknown: async () => lease, retryFailed: async () => lease, resumeBlockedAuth: async () => lease,
    loadForExecution: async () => twoHooks,
    getDataCleanupTarget: async () => ({ mode: 'SHARED_TENANT_SCOPE' as const }),
    getSecretCleanupTarget: async () => ({ tenantId: 'tenant-a', references: [] }),
    getReceipt: async () => null,
    createReceipt: async () => {},
    beginEffect: async () => ({ workflowId: twoHooks.id, stepKey: 'hook:billing-cleanup',
      operationKey: 'tenant-purge:purge-a:hook:billing-cleanup', providerId: 'billing', status: 'DISPATCHING' as const,
      receiptReference: null, version: 2 }),
    confirmAndAdvance: async (_actor: TenantContext, _lease: TenantPurgeLease, _step: string, _version: number, _receiptVersion: number, _ref: string, step: TenantPurgeWorkflow['step'], cursor: number) => {
      assert.equal(step, 'MODULE_HOOKS'); assert.equal(cursor, 1);
    },
    advanceStep: async () => {}, markEffect: async () => {},
  };
  const worker = new TenantPurgeWorkflowWorker({ repository, providers: state.providers });
  assert.equal(await worker.runOneStep(actor,lease), 'STEP_COMPLETED');
});

test('shared data cleanup receives only tenant-scoped target evidence', async () => {
  const dataStep = { ...workflow, step: 'DATA_CLEANUP' as const, cursor: 0 };
  const state = setup(['CONFIRMED'], dataStep);
  assert.equal(await state.worker.runOneStep(actor, lease), 'STEP_COMPLETED');
  assert.deepEqual(state.dataTarget(), { mode: 'SHARED_TENANT_SCOPE' });
  assert.deepEqual(state.calls, ['receipt-pending', 'dispatching', 'advance:SECRET_CLEANUP:0']);
});

test('dedicated cleanup receives exact persisted creation ownership evidence', async () => {
  const dataStep = { ...workflow, step: 'DATA_CLEANUP' as const, cursor: 0 };
  const target: TenantPurgeDataTarget = { mode:'OWNED_DEDICATED_RESOURCE', provisioningWorkflowId:'provision-a',
    planVersion:2, providerId:'postgres', targetRef:'target-a', resourceRef:'resource-a', receiptRef:'receipt-a', ownership:'CREATED_BY_JOB' };
  const state = setup(['CONFIRMED'],dataStep,target);
  assert.equal(await state.worker.runOneStep(actor,lease),'STEP_COMPLETED');
  assert.deepEqual(state.dataTarget(),target);
});

test('secret cleanup receives only the current tenant opaque reference snapshot', async () => {
  const plainStringMustNotSatisfyOpaqueRef: PlainStringIsNotAnOpaqueSecretRef = false;
  assert.equal(plainStringMustNotSatisfyOpaqueRef, false);
  const secretStep = { ...workflow, step: 'SECRET_CLEANUP' as const, cursor: 0 };
  const target: TenantPurgeSecretTarget = { tenantId: 'tenant-a', references: [
    { ownerKind: 'CONFIG_NODE', ownerId: 'config-node-a', ownerSlot: 'value', secretRef: 'vault-ref-a' as OpaqueSecretRef },
  ] };
  const state = setup(['CONFIRMED'], secretStep, { mode: 'SHARED_TENANT_SCOPE' }, target);
  assert.equal(await state.worker.runOneStep(actor, lease), 'STEP_COMPLETED');
  assert.deepEqual(state.observedSecretTarget(), target);
  assert.deepEqual(state.calls, ['receipt-pending', 'dispatching', 'advance:TOMBSTONE:0']);
});
