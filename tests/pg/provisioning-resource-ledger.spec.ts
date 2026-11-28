import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantError } from '@ts-foundation/tenant-core';
import type { ProvisioningResource } from '@ts-foundation/tenant-core';
import { PgProvisioningResourceUnitOfWork } from '../../packages/tenant-postgres/src/provisioning-resource-unit-of-work.js';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/uow.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

async function seed(targetKind: ProvisioningResource['targetKind'] = 'CREATE_NEW') {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 18);
  const tenantId = `resource-${suffix}`;
  const workflowId = `workflow-${suffix}`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'resource','INACTIVE','PENDING','SHARED',1)", [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at)
    VALUES($1,1,$2,'postgres','profile-a','schema-v1',$3::jsonb,'test-actor',$4,now())`, [tenantId, targetKind,
    JSON.stringify([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]), `request-${suffix}`]);
  await fixture.pool.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,1)', [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,owner,lease_until,plan_version,initiator_subject_id,authorized_subject_id) VALUES($1,$2,'PROVISION','RUNNING','CREATE',1,$3,clock_timestamp()+interval '1 hour',1,'test-actor','test-actor')", [workflowId, tenantId, `resource-worker-${suffix}`]);
  return { tenantId, workflowId };
}

function lease(workflowId: string, owner = `resource-worker-${workflowId.slice('workflow-'.length)}`, attempt = 1) {
  return { id: workflowId, owner, attempt };
}

function createResource(uow: PgProvisioningResourceUnitOfWork, record: ProvisioningResource, subjectId = 'test-actor', executionLease = lease(record.workflowId)) {
  return uow.transaction(tx => tx.resources.create(record, subjectId, executionLease));
}

function compareResourceAndSet(uow: PgProvisioningResourceUnitOfWork, record: ProvisioningResource, expectedVersion: number, subjectId = 'test-actor', executionLease = lease(record.workflowId)) {
  return uow.transaction(tx => tx.resources.compareAndSet(record, expectedVersion, subjectId, executionLease));
}

function intent(input: { tenantId: string; workflowId: string; targetKind?: ProvisioningResource['targetKind'] }): ProvisioningResource {
  return Object.freeze({
    workflowId: input.workflowId, tenantId: input.tenantId, planVersion: 1, step: 'CREATE', attempt: 1, sequence: 1,
    operationKey: `provision:${input.workflowId}:p1:create:a1`, providerId: 'postgres', targetRef: 'profile-a',
    targetKind: input.targetKind ?? 'CREATE_NEW', status: 'PENDING', outcome: null, resourceRef: null, ownership: null,
    receiptRef: null, runtimeSecretRef: null, proof: Object.freeze({}), version: 1,
    createdAt: '2026-11-19T00:00:00.000Z', updatedAt: '2026-11-19T00:00:00.000Z',
  });
}

test('resource ledger persists intent and opaque runtime SecretRef, then performs versioned CAS', async () => {
  const { tenantId, workflowId } = await seed();
  const uow = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  const initial = intent({ tenantId, workflowId });
  await createResource(uow, initial);
  await assert.rejects(createResource(uow, Object.freeze({ ...initial,
    operationKey: `wrong-target:${workflowId}`, sequence: 2, targetRef: 'other-profile' })),
  (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  const durableIntent = await uow.transaction(tx => tx.resources.getLatest(workflowId));
  assert.deepEqual(durableIntent, initial);

  const confirmed: ProvisioningResource = Object.freeze({ ...initial, status: 'RESOURCE_CONFIRMED', outcome: 'CONFIRMED',
    resourceRef: 'database-a', ownership: 'CREATED_BY_JOB', receiptRef: 'receipt-a', runtimeSecretRef: 'secretref-runtime-a',
    proof: Object.freeze({ marker: 'confirmed' }), version: 2, updatedAt: '2026-11-19T00:01:00.000Z' });
  await compareResourceAndSet(uow, confirmed, 1);
  await assert.rejects(fixture.pool.query("UPDATE foundation.provisioning_resource SET provider_id='other-provider' WHERE workflow_id=$1", [workflowId]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query("UPDATE foundation.provisioning_resource SET status='VERIFIED' WHERE workflow_id=$1", [workflowId]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.provisioning_resource(
    workflow_id,operation_key,tenant_id,plan_version,provider_id,target_ref,target_kind,step,attempt,sequence,status,outcome,proof)
    VALUES($1,$2,$3,1,'postgres','profile-a','CREATE_NEW','CREATE',1,2,'PENDING',NULL,'{"password":"must-not-persist"}'::jsonb)`,
  [workflowId, `unsafe-proof-${workflowId}`, tenantId]),
  (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.provisioning_resource(
    workflow_id,operation_key,tenant_id,plan_version,provider_id,target_ref,target_kind,step,attempt,sequence,status,outcome)
    VALUES($1,$2,$3,1,'postgres','profile-a','CREATE_NEW','CREATE',1,2,'PENDING','CONFIRMED')`,
  [workflowId, `bad-outcome-${workflowId}`, tenantId]),
  (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.provisioning_resource(
    workflow_id,operation_key,tenant_id,plan_version,provider_id,target_ref,target_kind,step,attempt,sequence,status,outcome)
    VALUES($1,$2,$3,1,'postgres','profile-a','CREATE_NEW','CREATE',1,1,'CREATE_UNKNOWN','UNKNOWN')`,
  [workflowId, `bypassed-initial-intent-${workflowId}`, tenantId]),
  (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  const stored = await uow.transaction(tx => tx.resources.getLatest(workflowId));
  assert.equal(stored?.status, 'RESOURCE_CONFIRMED');
  assert.equal(stored?.runtimeSecretRef, 'secretref-runtime-a');
  assert.equal(JSON.stringify(stored).includes('secret-value'), false);
  assert.equal(stored?.version, 2);
});

test('ledger rejects stale CAS, immutable identity mutation, duplicate keys and illegal transitions', async () => {
  const { tenantId, workflowId } = await seed();
  const uow = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  const initial = intent({ tenantId, workflowId });
  await createResource(uow, initial);
  const confirmed: ProvisioningResource = Object.freeze({ ...initial, status: 'RESOURCE_CONFIRMED', outcome: 'CONFIRMED',
    resourceRef: 'database-a', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'secretref-a', version: 2,
    updatedAt: '2026-11-19T00:01:00.000Z' });
  await compareResourceAndSet(uow, confirmed, 1);
  await assert.rejects(compareResourceAndSet(uow, confirmed, 1),
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  const changedIdentity = Object.freeze({ ...confirmed, providerId: 'other-provider', version: 3 });
  await assert.rejects(compareResourceAndSet(uow, changedIdentity, 2),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  await assert.rejects(compareResourceAndSet(uow, Object.freeze({ ...confirmed, tenantId: 'other-tenant', version: 3 }), 2),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  await assert.rejects(compareResourceAndSet(uow, Object.freeze({ ...confirmed, planVersion: 2, version: 3 }), 2),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal(await uow.transaction(tx => tx.resources.getLatest(`other-${workflowId}`)), null);
  const illegal: ProvisioningResource = Object.freeze({ ...confirmed, status: 'VERIFIED', version: 3 });
  await assert.rejects(compareResourceAndSet(uow, illegal, 2),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  await assert.rejects(createResource(uow, initial),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal((await uow.transaction(tx => tx.resources.getLatest(workflowId)))?.version, 2);
});

test('ADOPT ledger rows cannot claim job ownership or a destructive state', async () => {
  const { tenantId, workflowId } = await seed('ADOPT_EXISTING');
  const uow = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  const adopted = Object.freeze({ ...intent({ tenantId, workflowId, targetKind: 'ADOPT_EXISTING' }), step: 'ADOPT' as const,
    operationKey: `provision:${workflowId}:p1:adopt:a1`, status: 'PENDING' as const });
  await createResource(uow, adopted);
  const forged = Object.freeze({ ...adopted, status: 'ADOPTED_EXTERNAL' as const, ownership: 'CREATED_BY_JOB' as const,
    resourceRef: 'external-db', outcome: 'CONFIRMED' as const, version: 2 });
  await assert.rejects(compareResourceAndSet(uow, forged, 1));
  assert.equal((await uow.transaction(tx => tx.resources.getLatest(workflowId)))?.status, 'PENDING');
});

test('resource intent and state changes roll back with audit or outbox failure', async () => {
  const { tenantId, workflowId } = await seed();
  const uow = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  for (const failingTable of ['audit', 'outbox']) {
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `fail_resource_${suffix}`;
    const triggerName = `fail_resource_${suffix}`;
    await fixture.pool.query(`CREATE FUNCTION foundation.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $body$ BEGIN RAISE EXCEPTION 'injected resource event failure' USING ERRCODE='P0001'; END $body$`);
    await fixture.pool.query(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON foundation.${failingTable} FOR EACH ROW EXECUTE FUNCTION foundation.${functionName}()`);
    try {
      await assert.rejects(uow.transaction(async tx => {
        await tx.resources.create(intent({ tenantId, workflowId }), 'test-actor', lease(workflowId));
        const aggregateId = `provisioning-resource:${workflowId}:1`;
        await tx.appendAudit({ eventId: `event-${suffix}`, aggregateId, aggregateVersion: 1, actorId: 'test-actor', action: 'resource.intent', requestId: workflowId, occurredAt: '2026-11-19T00:00:00.000Z' });
        const resourceIntent = intent({ tenantId,workflowId });
        await tx.appendOutbox({ eventId: `event-${suffix}`, aggregateId, aggregateVersion: 1,
          type: 'tenant.provisioning-resource.intent', payload: { workflowId,tenantId,planVersion:1,
            operationKey:resourceIntent.operationKey,step:'CREATE',status:'PENDING' }, occurredAt: '2026-11-19T00:00:00.000Z' });
      }));
    } finally {
      await fixture.pool.query(`DROP TRIGGER ${triggerName} ON foundation.${failingTable}`);
      await fixture.pool.query(`DROP FUNCTION foundation.${functionName}()`);
    }
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.provisioning_resource WHERE workflow_id=$1', [workflowId])).rows[0]?.n, 0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action=\'resource.intent\'', [`provisioning-resource:${workflowId}:1`])).rows[0]?.n, 0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1 AND type=\'tenant.provisioning-resource.intent\'', [`provisioning-resource:${workflowId}:1`])).rows[0]?.n, 0);
  }
});

test('resource intent and CAS require the exact live workflow lease', async () => {
  const { tenantId, workflowId } = await seed();
  const uow = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  const initial = intent({ tenantId, workflowId });
  await assert.rejects(createResource(uow, initial, 'test-actor', lease(workflowId, 'other-worker')),
    (error: unknown) => error instanceof TenantError && error.code === 'LEASE_LOST');
  await createResource(uow, initial);

  const confirmed = Object.freeze({ ...initial, status: 'RESOURCE_CONFIRMED' as const, outcome: 'CONFIRMED' as const,
    resourceRef: 'database-a', ownership: 'CREATED_BY_JOB' as const, runtimeSecretRef: 'secretref-a', version: 2,
    updatedAt: '2026-11-19T00:01:00.000Z' });
  await fixture.pool.query('UPDATE foundation.workflow SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1', [workflowId]);
  await assert.rejects(compareResourceAndSet(uow, confirmed, 1),
    (error: unknown) => error instanceof TenantError && error.code === 'LEASE_LOST');
  assert.equal((await uow.transaction(tx => tx.resources.getLatest(workflowId)))?.status, 'PENDING');
});

test('unauthorized subject cannot create a resource intent', async () => {
  const { tenantId, workflowId } = await seed();
  const uow = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  await assert.rejects(createResource(uow, intent({ tenantId, workflowId }), 'different-subject'),
    (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  assert.equal((await uow.transaction(tx => tx.resources.getLatest(workflowId))), null);
});

test('blocked or completed workflow rejects resource writes', async () => {
  const uow = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  for (const state of ['BLOCKED_AUTH', 'COMPLETE']) {
    const { tenantId, workflowId } = await seed();
    await fixture.pool.query("UPDATE foundation.workflow SET state=$2,step=CASE WHEN $2='COMPLETE' THEN 'COMPLETE' ELSE step END,owner=NULL,lease_until=NULL WHERE id=$1", [workflowId,state]);
    await assert.rejects(createResource(uow, intent({ tenantId, workflowId }), 'test-actor', lease(workflowId, `resource-worker-${workflowId.slice('workflow-'.length)}`)),
      (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  }
});

test('unknown migration and verification outcomes can be reconciled to confirmed results', async () => {
  const { tenantId, workflowId } = await seed();
  const uow = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  for (const step of ['MIGRATE', 'VERIFY'] as const) {
    await fixture.pool.query('UPDATE foundation.workflow SET step=$2 WHERE id=$1', [workflowId, step]);
    const record: ProvisioningResource = Object.freeze({
      workflowId, tenantId, planVersion: 1, providerId: 'postgres', targetRef: 'profile-a', targetKind: 'CREATE_NEW',
      step, attempt: 1, sequence: step === 'MIGRATE' ? 1 : 2, operationKey: `provision:${workflowId}:${step.toLowerCase()}`,
      status: step === 'MIGRATE' ? 'MIGRATING' : 'VERIFYING', outcome: null, resourceRef: 'database-a',
      ownership: 'CREATED_BY_JOB', receiptRef: null, runtimeSecretRef: 'secretref-runtime-a', proof: Object.freeze({}),
      version: 1, createdAt: '2026-11-19T00:00:00.000Z', updatedAt: '2026-11-19T00:00:00.000Z',
    });
    await uow.transaction(tx => tx.resources.create(record, 'test-actor', lease(workflowId)));
    const uncertain = Object.freeze({ ...record, status: 'UNKNOWN' as const, outcome: 'UNKNOWN' as const, version: 2 });
    await uow.transaction(tx => tx.resources.compareAndSet(uncertain, 1, 'test-actor', lease(workflowId)));
    await assert.rejects(uow.transaction(tx => tx.resources.compareAndSet(Object.freeze({ ...uncertain,
      proof: Object.freeze({ reconciliation: 'unverified' }), version: 3 }), 2, 'test-actor', lease(workflowId))), /CONFLICT/);
    const confirmed = Object.freeze({ ...uncertain,
      status: step === 'MIGRATE' ? 'MIGRATED' as const : 'VERIFIED' as const,
      outcome: 'CONFIRMED' as const, version: 3 });
    await uow.transaction(tx => tx.resources.compareAndSet(confirmed, 2, 'test-actor', lease(workflowId)));
  }
});
