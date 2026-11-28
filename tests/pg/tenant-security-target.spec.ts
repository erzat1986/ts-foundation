import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgSecurityChangeCoordinator } from '../../packages/tenant-postgres/src/security-change-coordinator.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const factory = new TenantContextFactory({ async verify() {
  return { subjectId: 'move-actor', sessionRef: 'move-session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z' };
} }, { async assertCanSelect() {} });
const actor = await factory.create('synthetic-test-identity', 'move-tenant');

test('T14 exposes TENANT intent through the core coordinator and persists completion', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES('move-tenant','before','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('move-tenant','move-tenant',0)");
  const coordinator = new PgSecurityChangeCoordinator(fixture.pool);
  const target = { kind: 'TENANT', targetId: 'move-tenant', expectedVersion: 1 } as const;
  let authorizationChecks = 0;
  const result = await coordinator.run(actor, target, async (_tx, persisted) => {
    authorizationChecks += 1;
    assert.deepEqual(persisted, authorizationChecks === 1 ? target : { ...target, intentState: 'PENDING' });
  }, async (tx, persisted) => {
    const tenant = await tx.tenants.get(persisted.targetId);
    assert.ok(tenant);
    await tx.tenants.updateVersioned({ ...tenant, name: 'after', version: 2 }, 1);
    return tenant.id;
  });
  assert.equal(result.status, 'COMPLETE');
  assert.equal(result.value, 'move-tenant');
  assert.equal(authorizationChecks, 2);
  assert.equal((await fixture.pool.query('SELECT kind,state FROM foundation.security_intent WHERE id=$1', [result.intentId])).rows[0]!.kind, 'TENANT');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [result.intentId])).rows[0]!.state, 'COMPLETE');
  assert.equal((await fixture.pool.query('SELECT name,version FROM foundation.tenant WHERE id=$1', ['move-tenant'])).rows[0]!.name, 'after');
});
