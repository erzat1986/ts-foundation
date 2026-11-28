import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '@ts-foundation/tenant-core';
import { TenantPurgeMaintenanceWorker } from '../../packages/tenant-runtime-node/src/maintenance-worker.js';
import { TenantContextFactory } from '../../packages/tenant-runtime-node/src/context.js';
import type { TenantPurgeMaintenanceService } from '../../packages/tenant-runtime-node/src/maintenance-worker.js';

const factory = new TenantContextFactory({
  async verify(credential) {
    if (credential !== 'fresh') throw new Error('UNAUTHENTICATED');
    return { subjectId:'operator-a',sessionRef:`session-${Date.now()}`,identityVersion:1,verifiedAt:new Date().toISOString() };
  },
},{ async assertCanSelect() {} });

test('maintenance worker rejects missing options or execution dependencies', () => {
  assert.throws(() => new TenantPurgeMaintenanceWorker(undefined as never),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => new TenantPurgeMaintenanceWorker({ getFreshActor: async () => factory.create('fresh', 'tenant-a'),
    service: {} as never, owner: 'worker-a', leaseMs: 5_000 }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => new TenantPurgeMaintenanceWorker({ getFreshActor: async () => factory.create('fresh', 'tenant-a'),
    service: {} as never, owner: 'worker-a', leaseMs: 0 }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('maintenance worker classifies invalid lease settings separately from missing dependencies', () => {
  const service: TenantPurgeMaintenanceService = {
    async claimPurge() { return null; }, async resumeUnknownPurge() { return null; },
    async retryFailedPurge() { return null; }, async resumeBlockedPurge() { return null; }, async runOnePurgeStep() { return 'STEP_COMPLETED'; },
  };
  for (const invalid of [
    { owner: '', leaseMs: 5_000 }, { owner: 'worker-a', leaseMs: 0 }, { owner: 'worker-a', leaseMs: 86_400_001 },
  ]) {
    assert.throws(() => new TenantPurgeMaintenanceWorker({ getFreshActor: async () => factory.create('fresh', 'tenant-a'),
      service, ...invalid }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_LEASE');
  }
});

test('maintenance wrapper obtains a fresh trusted identity and advances at most one step per call', async () => {
  let identityCalls=0; let runCalls=0; let claimCalls=0;
  const service: TenantPurgeMaintenanceService = {
    async claimPurge(actor,workflowId,owner,leaseMs) {
      claimCalls++; assert.equal(actor.subjectId,'operator-a'); assert.equal(workflowId,'purge-a');
      assert.equal(owner,'worker-a'); assert.equal(leaseMs,5_000);
      return { id:workflowId,owner,attempt:claimCalls };
    },
    async resumeUnknownPurge() { throw new Error('unexpected recovery'); },
    async retryFailedPurge() { throw new Error('unexpected recovery'); },
    async resumeBlockedPurge() { throw new Error('unexpected recovery'); },
    async runOnePurgeStep(_actor,lease) { runCalls++; assert.equal(lease.attempt,runCalls); return 'STEP_COMPLETED'; },
  };
  const worker = new TenantPurgeMaintenanceWorker({
    async getFreshActor() { identityCalls++; return factory.create('fresh','tenant-a'); },
    service,owner:'worker-a',leaseMs:5_000,
  });
  assert.equal(await worker.runOne('purge-a'),'STEP_COMPLETED');
  assert.equal(await worker.runOne('purge-a'),'STEP_COMPLETED');
  assert.deepEqual({ identityCalls,claimCalls,runCalls },{ identityCalls:2,claimCalls:2,runCalls:2 });
});

test('maintenance worker rejects a runtime lease that does not match the requested workflow', async () => {
  const service: TenantPurgeMaintenanceService = {
    async claimPurge() { return { id:'another-workflow',owner:'worker-a',attempt:1 }; },
    async resumeUnknownPurge() { return null; }, async retryFailedPurge() { return null; }, async resumeBlockedPurge() { return null; },
    async runOnePurgeStep() { throw new Error('must not execute an invalid lease'); },
  };
  const worker = new TenantPurgeMaintenanceWorker({
    async getFreshActor() { return factory.create('fresh','tenant-a'); }, service, owner:'worker-a', leaseMs:5_000,
  });
  await assert.rejects(worker.runOne('purge-a'),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_LEASE');
});
