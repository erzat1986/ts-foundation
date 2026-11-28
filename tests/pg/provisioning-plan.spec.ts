import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { TenantError } from '@ts-foundation/tenant-core';
import { PgProvisioningPlanService, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import { PgProvisioningPlanRepository } from '../../packages/tenant-postgres/src/provisioning-plan-repository.js';
import type { TransactionQuery } from '../../packages/tenant-postgres/src/tenant-repository.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

async function setup() {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const tenantId = `plan-${suffix}`;
  const subjectId = `plan-admin-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, tenantId);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'plan','INACTIVE','PENDING','SHARED',1)", [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['tenant:provision'],false,'ACTIVE',1)", [`plan-grant-${suffix}`, subjectId]);
  const service = new PgProvisioningPlanService(fixture.pool, {
    nextId: () => `plan-event-${randomUUID()}`,
    clock: { now: () => '2026-11-19T02:03:04.000Z' },
  });
  return { tenantId, actor, service };
}

test('rejects persisted provisioning plans with non-finite timestamps as INVALID_INPUT', async () => {
  const { tenantId, actor } = await setup();
  await fixture.pool.query(`INSERT INTO foundation.provisioning_plan
    (tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at)
    VALUES($1,1,'CREATE_NEW','postgres','profile-a','schema-v1',
      '[{"moduleId":"orders","alias":"primary","expectedBindingVersion":null}]'::jsonb,$2,'infinite-time','infinity'::timestamptz)`,
  [tenantId, actor.subjectId]);
  await fixture.pool.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,1)', [tenantId]);
  const query = fixture.pool.query.bind(fixture.pool) as unknown as TransactionQuery;
  const repository = new PgProvisioningPlanRepository(query);
  await assert.rejects(repository.getCurrent(tenantId),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

const command = (tenantId: string, expectedVersion: number | null) => ({
  tenantId, expectedVersion, targetKind: 'CREATE_NEW' as const, providerId: 'postgres', targetRef: 'profile-a',
  migrationPolicyId: 'schema-v1', routes: [{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }],
});

test('persists immutable plan history, current pointer, and matching audit/outbox metadata', async () => {
  const { tenantId, actor, service } = await setup();
  const first = await service.put(actor, command(tenantId, null));
  const second = await service.put(actor, { ...command(tenantId, 1), targetRef: 'profile-b' });
  assert.equal(first.version, 1);
  assert.equal(second.version, 2);
  const history = await fixture.pool.query<{ version: number; target_ref: string }>('SELECT version::int AS version,target_ref FROM foundation.provisioning_plan WHERE tenant_id=$1 ORDER BY version', [tenantId]);
  assert.deepEqual(history.rows, [{ version: 1, target_ref: 'profile-a' }, { version: 2, target_ref: 'profile-b' }]);
  assert.equal((await fixture.pool.query('SELECT version::int AS version FROM foundation.provisioning_plan_current WHERE tenant_id=$1', [tenantId])).rows[0]?.version, 2);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='tenant.provisioning-plan.put'", [tenantId])).rows[0]?.n, 2);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1 AND type='tenant.provisioning-plan.updated'", [tenantId])).rows[0]?.n, 2);
});

test('database rejects skipped plan versions and non-monotonic current pointers', async () => {
  const { tenantId, actor, service } = await setup();
  await service.put(actor, command(tenantId, null));
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.provisioning_plan
    (tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at)
    VALUES($1,3,'CREATE_NEW','postgres','skipped','schema-v1',$2::jsonb,$3,'skipped-plan',now())`,
  [tenantId,JSON.stringify([{moduleId:'orders',alias:'primary',expectedBindingVersion:null}]),actor.subjectId]),
  (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query('UPDATE foundation.provisioning_plan_current SET version=1 WHERE tenant_id=$1',[tenantId]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  assert.equal((await fixture.pool.query('SELECT version::int AS version FROM foundation.provisioning_plan_current WHERE tenant_id=$1',[tenantId])).rows[0]?.version,1);
});

test('serializes concurrent updates on tenant row and allows only one expected-version winner', async () => {
  const { tenantId, actor, service } = await setup();
  await service.put(actor, command(tenantId, null));
  const attempts = await Promise.allSettled([
    service.put(actor, { ...command(tenantId, 1), targetRef: 'profile-left' }),
    service.put(actor, { ...command(tenantId, 1), targetRef: 'profile-right' }),
  ]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  const failed = attempts.find(result => result.status === 'rejected');
  assert.equal(failed?.status, 'rejected');
  assert.ok(failed.reason instanceof TenantError && failed.reason.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.provisioning_plan WHERE tenant_id=$1', [tenantId])).rows[0]?.n, 2);
});

test('rejects plan mutation while a workflow is active or resource outcome is UNKNOWN', async () => {
  const { tenantId, actor, service } = await setup();
  await service.put(actor, command(tenantId, null));
  await fixture.pool.query("INSERT INTO foundation.workflow(id,tenant_id,type,plan_version) VALUES($1,$2,'PROVISION',1)", [`active-${tenantId}`,tenantId]);
  await assert.rejects(service.put(actor, { ...command(tenantId, 1), targetRef: 'blocked-active' }),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  await fixture.pool.query("UPDATE foundation.workflow SET state='COMPLETE',step='COMPLETE' WHERE tenant_id=$1", [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.provisioning_resource(workflow_id,operation_key,tenant_id,plan_version,provider_id,target_ref,target_kind,step,attempt,sequence,status,outcome,version) VALUES($1,$2,$3,1,'postgres','profile-a','CREATE_NEW','CREATE',1,1,'PENDING',NULL,1)",
    [`active-${tenantId}`,`unknown-${tenantId}`,tenantId]);
  await fixture.pool.query("UPDATE foundation.provisioning_resource SET status='CREATE_UNKNOWN',outcome='UNKNOWN',version=2 WHERE workflow_id=$1", [`active-${tenantId}`]);
  await assert.rejects(service.put(actor, { ...command(tenantId, 1), targetRef: 'blocked-unknown' }),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.provisioning_plan WHERE tenant_id=$1', [tenantId])).rows[0]?.n, 1);
});

test('rolls plan version/current pointer and audit back when outbox write fails', async () => {
  const { tenantId, actor, service } = await setup();
  await service.put(actor, command(tenantId, null));
  const suffix = randomUUID().replaceAll('-', '');
  const functionName = `fail_plan_outbox_${suffix}`;
  const triggerName = `fail_plan_outbox_${suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $body$ BEGIN RAISE EXCEPTION 'injected outbox failure' USING ERRCODE='P0001'; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.${functionName}()`);
  try {
    await assert.rejects(service.put(actor, { ...command(tenantId, 1), targetRef: 'profile-failed' }));
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${triggerName} ON foundation.outbox`);
    await fixture.pool.query(`DROP FUNCTION foundation.${functionName}()`);
  }
  assert.deepEqual((await fixture.pool.query('SELECT version::int AS version,target_ref FROM foundation.provisioning_plan WHERE tenant_id=$1', [tenantId])).rows, [{ version: 1, target_ref: 'profile-a' }]);
  assert.equal((await fixture.pool.query('SELECT version::int AS version FROM foundation.provisioning_plan_current WHERE tenant_id=$1', [tenantId])).rows[0]?.version, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='tenant.provisioning-plan.put'", [tenantId])).rows[0]?.n, 1);
});

test('database constraints reject malformed routes and new unpinned provisioning workflows while preserving old unpinned rows', async () => {
  const { tenantId, actor, service } = await setup();
  await service.put(actor, command(tenantId, null));
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at)
    VALUES($1,2,'CREATE_NEW','postgres','bad-routes','schema-v1',$2::jsonb,$3,'bad-routes',now())`,
  [tenantId, JSON.stringify([
    { moduleId: 'orders', alias: 'primary', expectedBindingVersion: null },
    { moduleId: 'orders', alias: 'primary', expectedBindingVersion: null },
  ]), actor.subjectId]), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query("INSERT INTO foundation.workflow(id,tenant_id,type) VALUES($1,$2,'PROVISION')", [`unpinned-new-${tenantId}`,tenantId]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');

  const oldId = `legacy-${tenantId}`;
  await fixture.pool.query('ALTER TABLE foundation.workflow DISABLE TRIGGER workflow_provision_requires_plan_version');
  try {
    await fixture.pool.query("INSERT INTO foundation.workflow(id,tenant_id,type,state) VALUES($1,$2,'PROVISION','PENDING')", [oldId,tenantId]);
  } finally {
    await fixture.pool.query('ALTER TABLE foundation.workflow ENABLE TRIGGER workflow_provision_requires_plan_version');
  }
  await fixture.pool.query("UPDATE foundation.workflow SET state='RUNNING' WHERE id=$1", [oldId]);
  assert.equal((await fixture.pool.query('SELECT plan_version FROM foundation.workflow WHERE id=$1', [oldId])).rows[0]?.plan_version, null);
});

test('prevent editing or deleting historical provisioning plan versions', async () => {
  const { tenantId, actor, service } = await setup();
  await service.put(actor, command(tenantId, null));
  await assert.rejects(fixture.pool.query("UPDATE foundation.provisioning_plan SET target_ref='tampered' WHERE tenant_id=$1 AND version=1", [tenantId]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query('DELETE FROM foundation.provisioning_plan WHERE tenant_id=$1 AND version=1', [tenantId]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
});
