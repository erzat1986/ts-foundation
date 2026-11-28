import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { TenantError, TenantProvisioningRequestService } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator } from '@ts-foundation/tenant-core';
import { PgProvisioningRequestHasher, PgProvisioningRequestUnitOfWork, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

async function setup(options: { subjectId?: string; unselected?: boolean } = {}) {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const tenantId = `provision-${suffix}`;
  const subjectId = options.subjectId ?? `provision-admin-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, options.unselected ? null : tenantId);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'target','INACTIVE','PENDING','SHARED',1)", [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at) VALUES($1,1,'CREATE_NEW','postgres','profile-test','schema-v1',$2::jsonb,$3,$4,now())", [tenantId, JSON.stringify([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]), subjectId, `plan-${suffix}`]);
  await fixture.pool.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,1)', [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['tenant:provision'],false,'ACTIVE',1)", [`provision-grant-${suffix}`, subjectId]);
  const service = (nextId: () => string = () => `provision-id-${randomUUID()}`, pool: Pool = fixture.pool, identityRevalidator?: IdentityRevalidator) => new TenantProvisioningRequestService({
    uow: new PgProvisioningRequestUnitOfWork(pool, identityRevalidator),
    hasher: new PgProvisioningRequestHasher(),
    clock: { now: () => '2026-11-19T02:03:04.000Z' },
    nextId,
  });
  return { tenantId, subjectId, actor, service };
}

async function installWriteFailure(table: 'workflow' | 'audit' | 'idempotency', operation: 'INSERT' | 'UPDATE') {
  const suffix = randomUUID().replaceAll('-', '');
  const functionName = `fail_provision_${suffix}`;
  const triggerName = `fail_provision_${suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $trigger$ BEGIN RAISE EXCEPTION 'injected provisioning write failure' USING ERRCODE='P0001'; END $trigger$`);
  await fixture.pool.query(`CREATE TRIGGER ${triggerName} BEFORE ${operation} ON foundation.${table} FOR EACH ROW EXECUTE FUNCTION foundation.${functionName}()`);
  return async () => {
    await fixture.pool.query(`DROP TRIGGER ${triggerName} ON foundation.${table}`);
    await fixture.pool.query(`DROP FUNCTION foundation.${functionName}()`);
  };
}

test('concurrent identical requests commit one workflow and one audit and all replay the same id', async () => {
  const { tenantId, subjectId, actor } = await setup();
  let id = 0;
  const candidates: string[] = [];
  const serializablePool = {
    async connect() {
      const client = await fixture.pool.connect();
      await client.query("SET default_transaction_isolation='serializable'");
      return client;
    },
  } as Pool;
  const requests = (nextId: () => string = () => { const value = `created-${++id}`; candidates.push(value); return value; }) => new TenantProvisioningRequestService({
    uow: new PgProvisioningRequestUnitOfWork(serializablePool),
    hasher: new PgProvisioningRequestHasher(),
    clock: { now: () => '2026-11-19T02:03:04.000Z' },
    nextId,
  });
  const results = await Promise.all(Array.from({ length: 10 }, (_, index) => requests(() => { const value = `created-${++id}`; candidates.push(value); return value; }).request(actor, {
    tenantId, idempotencyKey: 'parallel-request', requestId: `parallel-${index}`, planVersion: 1,
  })));

  assert.equal(results.filter(result => result.status === 'CREATED').length, 1);
  assert.equal(results.filter(result => result.status === 'REPLAYED').length, 9);
  assert.equal(new Set(results.map(result => result.workflowId)).size, 1);
  const workflowId = results[0]!.workflowId;
  const workflow = await fixture.pool.query<{ type: string; plan_version: number; initiator_subject_id: string }>('SELECT type,plan_version::int AS plan_version,initiator_subject_id FROM foundation.workflow WHERE id=$1', [workflowId]);
  assert.deepEqual(workflow.rows, [{ type: 'PROVISION', plan_version: 1, initiator_subject_id: subjectId }]);
  const audit = await fixture.pool.query<{ actor_id: string; action: string; request_id: string }>('SELECT actor_id,action,request_id FROM foundation.audit WHERE aggregate_id=$1', [workflowId]);
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0]?.actor_id, subjectId);
  assert.equal(audit.rows[0]?.action, 'tenant.provision.request');
  assert.match(audit.rows[0]!.request_id, /^parallel-[0-9]$/);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.idempotency WHERE subject_id=$1 AND scope='tenant.provision' AND operation='request' AND key='parallel-request' AND state='COMPLETE' AND result_ref=$2", [subjectId,workflowId])).rows[0]!.n, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.workflow WHERE tenant_id=$1', [tenantId])).rows[0]!.n, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.workflow WHERE id=ANY($1::text[]) AND tenant_id=$2', [candidates,tenantId])).rows[0]!.n, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE event_id=ANY($1::text[])', [candidates])).rows[0]!.n, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=ANY($1::text[])', [candidates])).rows[0]!.n, 1);
});

test('new provisioning workflow initializes authorized subject from initiator', async () => {
  const { tenantId, subjectId, actor, service } = await setup();
  const result = await service().request(actor, {
    tenantId, idempotencyKey: 'authorized-subject', requestId: 'authorized-subject', planVersion: 1,
  });
  const workflow = await fixture.pool.query<{ initiator_subject_id: string; authorized_subject_id: string | null; handoff_version: number }>(
    'SELECT initiator_subject_id,authorized_subject_id,handoff_version::int AS handoff_version FROM foundation.workflow WHERE id=$1', [result.workflowId]);

  assert.deepEqual(workflow.rows, [{ initiator_subject_id: subjectId, authorized_subject_id: subjectId, handoff_version: 0 }]);
});

test('unselected trusted actor can request provisioning only through command-tenant authorization', async () => {
  const { tenantId, actor, service } = await setup({ unselected: true });
  const result = await service().request(actor,
    { tenantId, idempotencyKey: 'unselected-actor', requestId: 'unselected-actor', planVersion: 1 });
  assert.equal(result.tenantId, tenantId);
  const row = await fixture.pool.query<{ tenant_id: string; initiator_subject_id: string }>(
    'SELECT tenant_id,initiator_subject_id FROM foundation.workflow WHERE id=$1', [result.workflowId]);
  assert.deepEqual(row.rows, [{ tenant_id: tenantId, initiator_subject_id: actor.subjectId }]);
});

test('same actor key with another target payload conflicts, while revoked authorization blocks replay', async () => {
  const { tenantId, subjectId, actor, service } = await setup();
  const otherTenant = `${tenantId}-other`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'other','INACTIVE','PENDING','SHARED',1)", [otherTenant]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [otherTenant]);
  await fixture.pool.query("INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at) VALUES($1,1,'CREATE_NEW','postgres','profile-test','schema-v1',$2::jsonb,$3,$4,now())", [otherTenant, JSON.stringify([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]), subjectId, `plan-${randomUUID()}`]);
  await fixture.pool.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,1)', [otherTenant]);
  const requests = service();
  await requests.request(actor, { tenantId, idempotencyKey: 'target-key', requestId: 'target-original', planVersion: 1 });
  await assert.rejects(requests.request(actor, { tenantId: otherTenant, idempotencyKey: 'target-key', requestId: 'target-other', planVersion: 1 }),
    (error: unknown) => error instanceof TenantError && error.code === 'IDEMPOTENCY_CONFLICT');

  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [subjectId]);
  await assert.rejects(requests.request(actor, { tenantId, idempotencyKey: 'target-key', requestId: 'target-replay', planVersion: 1 }),
    (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
});

test('requires the requested current plan version for new work while preserving historical idempotent replay', async () => {
  const { tenantId, actor, service } = await setup();
  const requests = service();
  const original = await requests.request(actor, { tenantId, idempotencyKey: 'pinned-old-plan', requestId: 'first', planVersion: 1 });
  await fixture.pool.query("INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at) VALUES($1,2,'CREATE_NEW','postgres','profile-new','schema-v2',$2::jsonb,$3,$4,now())",
    [tenantId, JSON.stringify([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]), actor.subjectId, `plan-v2-${randomUUID()}`]);
  await fixture.pool.query('UPDATE foundation.provisioning_plan_current SET version=2 WHERE tenant_id=$1', [tenantId]);
  const replayed = await requests.request(actor, { tenantId, idempotencyKey: 'pinned-old-plan', requestId: 'replay', planVersion: 1 });
  assert.equal(replayed.status, 'REPLAYED');
  assert.equal(replayed.workflowId, original.workflowId);

  const fresh = await setup();
  await assert.rejects(fresh.service().request(fresh.actor, { tenantId: fresh.tenantId, idempotencyKey: 'stale-new-plan', requestId: 'stale', planVersion: 2 }),
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.workflow WHERE tenant_id=$1', [fresh.tenantId])).rows[0]?.n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.idempotency WHERE subject_id=$1 AND scope='tenant.provision' AND operation='request' AND key='stale-new-plan'", [fresh.actor.subjectId])).rows[0]?.n, 0);
});

test('audit failure rolls back workflow and idempotency so the same request can retry', async () => {
  const { tenantId, actor, service } = await setup();
  const collisionId = `audit-collision-${randomUUID()}`;
  await fixture.pool.query('INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at) VALUES($1,$2,1,$3,$4,$5,$6)',
    [collisionId, 'existing-aggregate', actor.subjectId, 'existing.event', 'existing-request', '2026-11-19T00:00:00Z']);
  const fixedIds = [`workflow-failed-${randomUUID()}`, collisionId];
  const command = { tenantId, idempotencyKey: 'retry-after-audit-error', requestId: 'request-failed', planVersion: 1 };
  await assert.rejects(service(() => fixedIds.shift() ?? randomUUID()).request(actor, command));
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.workflow WHERE tenant_id=$1', [tenantId])).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.idempotency WHERE subject_id=$1 AND scope='tenant.provision' AND operation='request' AND key=$2", [actor.subjectId,command.idempotencyKey])).rows[0]!.n, 0);
  assert.equal((await service().request(actor, { ...command, requestId: 'request-retry' })).status, 'CREATED');
});

test('an already committed pending idempotency record is retryable and does not create a second workflow', async () => {
  const { tenantId, subjectId, actor, service } = await setup();
  const key = 'existing-pending';
  const hasher = new PgProvisioningRequestHasher();
  const inputHash = await hasher.hash(`tenant-provision-request:v2\n${JSON.stringify({ tenantId, type: 'PROVISION', planVersion: 1 })}`);
  await fixture.pool.query("INSERT INTO foundation.idempotency(subject_id,scope,operation,key,input_hash) VALUES($1,'tenant.provision','request',$2,$3)", [subjectId,key,inputHash]);
  await assert.rejects(service().request(actor, { tenantId, idempotencyKey: key, requestId: 'pending-retry', planVersion: 1 }),
    (error: unknown) => error instanceof TenantError && error.code === 'RETRYABLE_CONFLICT');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.workflow WHERE tenant_id=$1', [tenantId])).rows[0]!.n, 0);
});

test('persists the exact canonical authenticated subject', async () => {
  const subjectId = `provision-admin-${randomUUID()}`;
  const { tenantId, actor, service } = await setup({ subjectId });
  const result = await service().request(actor, { tenantId, idempotencyKey: 'whitespace-subject', requestId: 'whitespace-request', planVersion: 1 });
  const workflow = await fixture.pool.query<{ initiator_subject_id: string }>('SELECT initiator_subject_id FROM foundation.workflow WHERE id=$1', [result.workflowId]);
  assert.deepEqual(workflow.rows, [{ initiator_subject_id: subjectId }]);
});

test('uses an optional host identity revalidator inside the request transaction', async () => {
  const { tenantId, actor, service } = await setup();
  const verified: string[] = [];
  const requests = service(undefined, fixture.pool, async identity => { verified.push(identity.subjectId); });
  await requests.request(actor, { tenantId, idempotencyKey: 'host-revalidator', requestId: 'host-revalidator', planVersion: 1 });
  assert.deepEqual(verified, [actor.subjectId]);
});

test('moves a pending tenant into provisioning once and permits an existing authorized replay after archival', async () => {
  const { tenantId, actor, service } = await setup();
  const requests = service();
  const first = await requests.request(actor, { tenantId, idempotencyKey: 'lifecycle-key', requestId: 'lifecycle-first', planVersion: 1 });
  assert.equal(first.status, 'CREATED');
  assert.equal((await fixture.pool.query('SELECT provisioning_state FROM foundation.tenant WHERE id=$1', [tenantId])).rows[0]!.provisioning_state, 'PROVISIONING');
  await assert.rejects(requests.request(actor, { tenantId, idempotencyKey: 'different-key', requestId: 'lifecycle-second', planVersion: 1 }),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  await fixture.pool.query("UPDATE foundation.tenant SET provisioning_state='READY',local_state='ARCHIVED',version=version+1 WHERE id=$1", [tenantId]);
  assert.equal((await requests.request(actor, { tenantId, idempotencyKey: 'lifecycle-key', requestId: 'lifecycle-replay', planVersion: 1 })).status, 'REPLAYED');
  await assert.rejects(requests.request(actor, { tenantId, idempotencyKey: 'after-ready', requestId: 'after-ready', planVersion: 1 }),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.workflow WHERE tenant_id=$1', [tenantId])).rows[0]!.n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.idempotency WHERE subject_id=$1 AND scope='tenant.provision' AND operation='request' AND key='different-key'", [actor.subjectId])).rows[0]!.n, 0);
});

test('rolls back every request row when workflow, audit, or idempotency writes fail', async t => {
  const cases = [
    { table: 'idempotency' as const, operation: 'INSERT' as const },
    { table: 'workflow' as const, operation: 'INSERT' as const },
    { table: 'audit' as const, operation: 'INSERT' as const },
    { table: 'idempotency' as const, operation: 'UPDATE' as const },
  ];
  for (const [index, failure] of cases.entries()) {
    await t.test(`${failure.table} ${failure.operation}`, async () => {
      const { tenantId, actor, service } = await setup();
      const workflowId = `injected-workflow-${randomUUID()}`;
      const eventId = `injected-event-${randomUUID()}`;
      const key = `injected-${index}`;
      const removeFailure = await installWriteFailure(failure.table, failure.operation);
      try {
        const ids = [workflowId, eventId];
        await assert.rejects(service(() => ids.shift()!).request(actor, { tenantId, idempotencyKey: key, requestId: `request-${key}`, planVersion: 1 }),
          (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'P0001');
        assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.workflow WHERE tenant_id=$1', [tenantId])).rows[0]!.n, 0);
        assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE event_id=$1 OR aggregate_id=$2', [eventId,workflowId])).rows[0]!.n, 0);
        assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.idempotency WHERE subject_id=$1 AND scope='tenant.provision' AND operation='request' AND key=$2", [actor.subjectId,key])).rows[0]!.n, 0);
        assert.equal((await fixture.pool.query('SELECT provisioning_state FROM foundation.tenant WHERE id=$1', [tenantId])).rows[0]!.provisioning_state, 'PENDING');
      } finally {
        await removeFailure();
      }
    });
  }
});
