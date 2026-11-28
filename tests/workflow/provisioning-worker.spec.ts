import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '../../packages/tenant-runtime-node/src/context.js';
import { TenantProvisioningWorker } from '../../packages/tenant-runtime-node/src/provisioning-worker.js';
import type { TenantProvisioningWorkerService } from '../../packages/tenant-runtime-node/src/provisioning-worker.js';

const factory = new TenantContextFactory({
  async verify(credential) {
    if (typeof credential !== 'string') throw new Error('UNAUTHENTICATED');
    return { subjectId:credential,sessionRef:`session-${credential}`,identityVersion:1,verifiedAt:new Date().toISOString() };
  },
},{ async assertCanSelect() {} });

test('provisioning worker rejects missing options before property access', () => {
  assert.throws(() => new TenantProvisioningWorker(undefined as never),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('provisioning worker gets a fresh trusted actor for every single-step invocation', async () => {
  const actors: string[] = [];
  let freshReads = 0;
  const service: TenantProvisioningWorkerService = {
    async runNext(actor,workflowId,workerId) {
      actors.push(actor.subjectId);
      assert.equal(workflowId,'workflow-a');
      assert.equal(workerId,'worker-a');
      return { status:'STEP_COMPLETED',step:'CREATE' };
    },
  };
  const worker = new TenantProvisioningWorker({
    async getFreshActor() { freshReads++; return factory.create(`subject-${freshReads}`,'tenant-a'); },
    service,workerId:'worker-a',
  });

  assert.equal((await worker.runOne('workflow-a')).status,'STEP_COMPLETED');
  assert.equal((await worker.runOne('workflow-a')).status,'STEP_COMPLETED');
  assert.deepEqual({ freshReads,actors },{ freshReads:2,actors:['subject-1','subject-2'] });
});

test('provisioning worker rejects untrusted host contexts before invoking the service', async () => {
  let serviceCalls=0;
  const worker = new TenantProvisioningWorker({
    async getFreshActor() { return { subjectId:'forged',sessionRef:'s',identityVersion:1,verifiedAt:'2026-11-20T00:00:00.000Z',selectedTenantId:'tenant-a' } as never; },
    service:{ async runNext() { serviceCalls++; return { status:'COMPLETE' }; } },workerId:'worker-a',
  });
  await assert.rejects(worker.runOne('workflow-a'),/UNTRUSTED_CONTEXT/);
  assert.equal(serviceCalls,0);
});
