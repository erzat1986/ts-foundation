import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProvisioningResourceService } from '../../packages/tenant-core/src/application/provisioning-resource.js';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { ProvisioningPlan } from '../../packages/tenant-core/src/model/provisioning-plan.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { ProvisioningResource } from '../../packages/tenant-core/src/model/provisioning-resource.js';
import type { ProvisioningResourceProvider } from '../../packages/tenant-core/src/ports/provisioning-resource.js';

const actor: TenantContext = {
  subjectId: 'provisioner', sessionRef: 'session-a', identityVersion: 1,
  verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'tenant-a',
};
const lease = Object.freeze({ id: 'workflow-a', owner: 'worker-a', attempt: 1 });

test('resource workflow advances one authorized step at a time and stops on UNKNOWN', async () => {
  const records: ProvisioningResource[] = [];
  const providerCalls: string[] = [];
  const authorizations: string[] = [];
  let lookups = 0;
  const plan: ProvisioningPlan = Object.freeze({
    tenantId: 'tenant-a', version: 2, targetKind: 'CREATE_NEW', providerId: 'postgres', targetRef: 'profile-a',
    migrationPolicyId: 'schema-v3', routes: Object.freeze([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]),
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const workflow = { id: 'workflow-a', tenantId: 'tenant-a', planVersion: 2, type: 'PROVISION' as const, initiatorSubjectId: 'provisioner', authorizedSubjectId: 'provisioner', state: 'RUNNING', owner: lease.owner, attempt: lease.attempt, leaseUntil: '2026-01-01T01:00:00.000Z' };
  const provider: ProvisioningResourceProvider = {
    async create(input) { providerCalls.push(`create:${input.operationKey}`); return { status: 'UNKNOWN' }; },
    async lookup(input) {
      providerCalls.push(`lookup:${input.operationKey}`);
      lookups += 1;
      return lookups === 1 ? { status: 'UNKNOWN' } : {
        status: 'CONFIRMED', resourceRef: 'db-a', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'secretref-a', receiptRef: 'receipt-a',
      };
    },
    async adopt() { throw new Error('wrong target kind'); },
    async applyApprovedMigrations(input) { providerCalls.push(`migrate:${input.migrationPolicyId}`); return { status: 'CONFIRMED', receiptRef: 'migrated' }; },
    async verify(input) { providerCalls.push(`verify:${input.migrationPolicyId}`); return { status: 'CONFIRMED', receiptRef: 'verified' }; },
  };
  const uow = {
    async transaction<T>(work: (tx: never) => Promise<T>) {
      const tx = {
        management: { async checkManagement(_actor: TenantContext, tenantId: string, action: string) { authorizations.push(`${tenantId}:${action}`); } },
        workflows: { async get(id: string) { return id === workflow.id ? workflow : null; } },
        plans: { async get(tenantId: string, version: number) { return tenantId === plan.tenantId && version === plan.version ? plan : null; } },
        resources: {
          async getLatest(id: string) { return records.filter(record => record.workflowId === id).at(-1) ?? null; },
          async assertExecutionLease() {},
          async create(record: ProvisioningResource) { records.push(record); },
          async compareAndSet(record: ProvisioningResource, expectedVersion: number) {
            const index = records.findIndex(current => current.operationKey === record.operationKey);
            if (index < 0 || records[index]!.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
            records[index] = record;
          },
        },
        async appendAudit() {},
        async appendOutbox() {},
      };
      return work(tx as never);
    },
  };
  let eventId = 0;
  const service = new ProvisioningResourceService({
    uow, provider, clock: { now: () => '2026-01-01T00:00:00.000Z' }, nextId: () => `event-${++eventId}`,
  });

  assert.equal((await service.createResource(actor, 'workflow-a', lease)).status, 'CREATE_UNKNOWN');
  await assert.rejects(service.applyApprovedMigrations(actor, 'workflow-a', lease), (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.deepEqual(providerCalls.map(call => call.split(':')[0]), ['create']);
  assert.equal((await service.reconcileCreate(actor, 'workflow-a', lease)).status, 'CREATE_UNKNOWN');
  assert.equal((await service.reconcileCreate(actor, 'workflow-a', lease)).status, 'RESOURCE_CONFIRMED');
  assert.equal((await service.applyApprovedMigrations(actor, 'workflow-a', lease)).status, 'MIGRATED');
  assert.equal((await service.verifyResource(actor, 'workflow-a', lease)).status, 'VERIFIED');
  assert.deepEqual(providerCalls.map(call => call.split(':')[0]), ['create', 'lookup', 'lookup', 'migrate', 'verify']);
  assert.equal(new Set(records.map(record => record.operationKey)).size, 3);
  assert.deepEqual(records.map(record => record.step), ['CREATE', 'MIGRATE', 'VERIFY']);
  assert.equal(authorizations.length, 11, 'authorization is checked before every step and again before persisting each provider result');
});
