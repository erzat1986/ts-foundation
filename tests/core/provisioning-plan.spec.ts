import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { ProvisioningPlanService } from '../../packages/tenant-core/src/application/provisioning-plan.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { ProvisioningPlan, PutProvisioningPlanCommand } from '../../packages/tenant-core/src/model/provisioning-plan.js';

const actor: TenantContext = { subjectId: 'admin', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z', selectedTenantId: 'untrusted' };
const command: PutProvisioningPlanCommand = {
  tenantId: 'tenant-a', expectedVersion: null, targetKind: 'CREATE_NEW', providerId: 'postgres',
  targetRef: 'profile-a', migrationPolicyId: 'schema-v1',
  routes: [{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }],
};

function setup(state: 'PENDING' | 'FAILED' | 'PROVISIONING' | 'READY' = 'PENDING') {
  let current: ProvisioningPlan | null = null;
  let activeWorkflow = false;
  let unknownResource = false;
  let failOutbox = false;
  let next = 0;
  const events: string[] = [];
  const calls: string[] = [];
  const service = new ProvisioningPlanService({
    uow: { async transaction<T>(work: (tx: never) => Promise<T>) {
      const before = current;
      const tx = {
        management: { async checkManagement(_actor: TenantContext, tenantId: string, action: string) { calls.push(`authorize:${tenantId}:${action}`); } },
        plans: {
          async lockTenant(tenantId: string) { calls.push(`lock:${tenantId}`); },
          async getProvisioningState() { return state; },
          async getCurrent() { return current; },
          async putVersioned(plan: ProvisioningPlan, expectedVersion: number | null) {
            if ((current?.version ?? null) !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
            current = plan;
          },
          async assertNoActiveWorkflow() { if (activeWorkflow) throw new TenantError('CONFLICT'); },
          async assertNoUnknownExternalResource() { if (unknownResource) throw new TenantError('CONFLICT'); },
        },
        async appendAudit() { events.push('audit'); },
        async appendOutbox() { if (failOutbox) throw new Error('outbox failure'); events.push('outbox'); },
      };
      try { return await work(tx as never); } catch (error) { current = before; events.length = 0; throw error; }
    } },
    nextId: () => `event-${++next}`,
    clock: { now: () => '2026-01-01T00:00:00.000Z' },
  });
  return {
    service, calls, events,
    get current() { return current; },
    set activeWorkflow(value: boolean) { activeWorkflow = value; },
    set unknownResource(value: boolean) { unknownResource = value; },
    set failOutbox(value: boolean) { failOutbox = value; },
  };
}

test('creates immutable plan version 1 and emits matching audit/outbox in the authorized transaction', async () => {
  const s = setup();
  const result = await s.service.put(actor, command);
  assert.deepEqual(result, { tenantId: 'tenant-a', version: 1, targetKind: 'CREATE_NEW', providerId: 'postgres', targetRef: 'profile-a', migrationPolicyId: 'schema-v1', routes: command.routes, createdAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(s.calls, ['authorize:tenant-a:tenant:provision', 'lock:tenant-a']);
  assert.deepEqual(s.events, ['audit', 'outbox']);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.routes), true);
  assert.equal(Object.isFrozen(result.routes[0]), true);
});

test('appends a new version with compare-and-swap and rejects a stale expected version', async () => {
  const s = setup();
  const first = await s.service.put(actor, command);
  const second = await s.service.put(actor, { ...command, expectedVersion: first.version, targetRef: 'profile-b' });
  assert.equal(second.version, 2);
  assert.equal(second.targetRef, 'profile-b');
  await assert.rejects(s.service.put(actor, { ...command, expectedVersion: 1 }), code('VERSION_CONFLICT'));
  assert.equal(s.current?.version, 2);
});

test('permits PENDING and FAILED tenants but rejects PROVISIONING and READY tenants', async () => {
  for (const state of ['PENDING', 'FAILED'] as const) assert.equal((await setup(state).service.put(actor, command)).version, 1);
  for (const state of ['PROVISIONING', 'READY'] as const) {
    const s = setup(state);
    await assert.rejects(s.service.put(actor, command), code('CONFLICT'));
    assert.equal(s.current, null);
  }
});

test('rejects an active workflow and an UNKNOWN external resource before writing', async () => {
  const active = setup(); active.activeWorkflow = true;
  await assert.rejects(active.service.put(actor, command), code('CONFLICT'));
  const unknown = setup(); unknown.unknownResource = true;
  await assert.rejects(unknown.service.put(actor, command), code('CONFLICT'));
  assert.equal(active.current, null); assert.equal(unknown.current, null);
});

test('authorizes before locking or touching the plan repository', async () => {
  const s = setup();
  const denied = new ProvisioningPlanService({
    uow: { async transaction<T>(work: (tx: never) => Promise<T>) { return work({
      management: { async checkManagement() { throw new TenantError('FORBIDDEN'); } },
      plans: { async lockTenant() { assert.fail('lock must not run before authorization'); } },
    } as never); } },
    nextId: () => 'unused', clock: { now: () => '2026-01-01T00:00:00.000Z' },
  });
  await assert.rejects(denied.put(actor, command), code('FORBIDDEN'));
  assert.deepEqual(s.calls, []);
});

test('rolls plan and audit back when outbox append fails', async () => {
  const s = setup(); s.failOutbox = true;
  await assert.rejects(s.service.put(actor, command), /outbox failure/);
  assert.equal(s.current, null);
  assert.deepEqual(s.events, []);
});

test('rejects malformed values, duplicate targets, and unknown fields before opening a transaction', async () => {
  const invalid: unknown[] = [
    { ...command, targetRef: '' }, { ...command, targetKind: 'DROP' }, { ...command, routes: [] },
    { ...command, providerId: '' }, { ...command, migrationPolicyId: '' },
    { ...command, routes: [{ ...command.routes[0], alias: '' }] },
    { ...command, routes: [{ ...command.routes[0], expectedBindingVersion: 0 }] },
    { ...command, routes: [command.routes[0], { ...command.routes[0] }] },
    { ...command, expectedVersion: -1 }, { ...command, secret: 'never persisted' },
  ];
  const s = setup();
  for (const value of invalid) await assert.rejects(Reflect.apply(s.service.put, s.service, [actor, value]), code('INVALID_INPUT'));
  assert.deepEqual(s.calls, []);
});

test('snapshots actor and route command before asynchronous authorization', async () => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let authorizedActor = '';
  const s = setup();
  const service = new ProvisioningPlanService({
    uow: { async transaction<T>(work: (tx: never) => Promise<T>) {
      return work({
        management: { async checkManagement(a: TenantContext) { await barrier; authorizedActor = a.subjectId; } },
        plans: {
          async lockTenant() {}, async getProvisioningState() { return 'PENDING' as const; }, async getCurrent() { return null; },
          async putVersioned(plan: ProvisioningPlan) { s.calls.push(`saved:${plan.tenantId}:${plan.routes[0]?.alias}`); },
          async assertNoActiveWorkflow() {}, async assertNoUnknownExternalResource() {},
        }, async appendAudit() {}, async appendOutbox() {},
      } as never);
    } }, nextId: () => 'id', clock: { now: () => '2026-01-01T00:00:00.000Z' },
  });
  const mutableActor = { ...actor }; const mutableCommand = { ...command, routes: [{ ...command.routes[0]! }] };
  const pending = service.put(mutableActor, mutableCommand);
  mutableActor.subjectId = 'attacker'; mutableCommand.tenantId = 'tenant-b'; mutableCommand.routes[0]!.alias = 'changed';
  release();
  await pending;
  assert.equal(authorizedActor, 'admin');
  assert.deepEqual(s.calls, ['saved:tenant-a:primary']);
});

function code(expected: string) {
  return (error: unknown) => error instanceof TenantError && error.code === expected;
}
