import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantCreateProvisioningService } from '../../packages/tenant-core/src/application/tenant-create-provisioning.js';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { CreateTenantAndProvisionCommand } from '../../packages/tenant-core/src/application/tenant-create-provisioning.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';

const actor: TenantContext = {
  subjectId: 'subject-a', sessionRef: 'session-a', identityVersion: 1,
  verifiedAt: '2026-11-27T00:00:00.000Z', selectedTenantId: 'tenant-a',
};

function createService(calls: { hash: number; plan: number; transaction: number }) {
  return new TenantCreateProvisioningService({
    uow: { async transaction() { calls.transaction++; throw new Error('transaction must not start'); } } as never,
    planFactory: (() => { calls.plan++; return { targetKind: 'CREATE_NEW', providerId: 'pg', targetRef: 'db',
      migrationPolicyId: 'safe', routes: [{ moduleId: 'module-a', alias: 'primary', expectedBindingVersion: null }] }; }) as never,
    hasher: { async hash() { calls.hash++; return 'a'.repeat(64); } },
    clock: { now: () => '2026-11-27T00:00:00.000Z' }, nextId: () => 'generated-id',
  });
}

function validCommand(): CreateTenantAndProvisionCommand {
  return { name: 'Tenant', parentId: null, isolationMode: 'SHARED', idempotencyKey: 'key-a', requestId: 'request-a' };
}

test('tenant create rejects unknown own command keys before hashing or opening a transaction', async () => {
  const calls = { hash: 0, plan: 0, transaction: 0 };
  const command = { ...validCommand(), tenantAlias: 'ignored-by-old-snapshot' } as unknown as CreateTenantAndProvisionCommand;
  await assert.rejects(createService(calls).create(actor, command),
    error => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.deepEqual(calls, { hash: 0, plan: 0, transaction: 0 });
});

test('tenant create rejects accessor command fields without evaluating them', async () => {
  const calls = { hash: 0, plan: 0, transaction: 0 };
  let reads = 0;
  const command = validCommand() as unknown as Record<string, unknown>;
  Object.defineProperty(command, 'name', { enumerable: true, get() { reads++; return 'Tenant'; } });
  await assert.rejects(createService(calls).create(actor, command as unknown as CreateTenantAndProvisionCommand),
    error => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.equal(reads, 0);
  assert.deepEqual(calls, { hash: 0, plan: 0, transaction: 0 });
});

test('root tenant creation accepts a trusted platform actor with no selected tenant', async () => {
  const calls = { hash: 0, plan: 0, transaction: 0 };
  const platformActor: TenantContext = { ...actor, selectedTenantId: null };
  await assert.rejects(createService(calls).create(platformActor, validCommand()), /transaction must not start/);
  assert.deepEqual(calls, { hash: 2, plan: 1, transaction: 1 });
});
