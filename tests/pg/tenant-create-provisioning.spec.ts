import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createTenantCreateApiHandlers, PgProvisioningHandoffService, PgProvisioningWorkflowService, PgSessionIdentityAdapter, PgTenantCreateProvisioningService } from '@ts-foundation/tenant-postgres';
import { TenantError } from '@ts-foundation/tenant-core';
import type { OpaqueSecretRef, ProvisioningResourceProvider } from '@ts-foundation/tenant-core';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('tenant create provisioning facade rejects malformed pool and missing options at construction', () => {
  assert.throws(() => new PgTenantCreateProvisioningService(fixture.pool,undefined as never),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => new PgTenantCreateProvisioningService({query() { return Promise.resolve({rows:[]}); }} as never,
    {clock:{now:()=>new Date().toISOString()},planFactory:()=>({targetKind:'CREATE_NEW',providerId:'provider',targetRef:'target',migrationPolicyId:'policy',routes:[]})}),
  (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => new PgTenantCreateProvisioningService(fixture.pool,
    {clock:{now:()=>new Date().toISOString()},planFactory:()=>({targetKind:'CREATE_NEW',providerId:'provider',targetRef:'target',migrationPolicyId:'policy',routes:[]}),maxDepth:65}),
  (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('POST /tenants atomically creates tenant, initial plan and provisioning workflow with replay-safe result', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  const subjectId = `tenant-create-actor-${suffix}`;
  const selectedTenantId = `tenant-create-context-${suffix}`;
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'Context','ACTIVE','READY','SHARED',1)`, [selectedTenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [selectedTenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['tenant:create-root','tenant:provision'],false,'ACTIVE',1)`, [`tenant-create-grant-${suffix}`, subjectId]);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, selectedTenantId);
  const service = new PgTenantCreateProvisioningService(fixture.pool, {
    clock: { now: () => '2026-11-21T00:00:00.000Z' },
    planFactory: () => ({ targetKind: 'CREATE_NEW', providerId: 'test-provider', targetRef: 'test-target',
      migrationPolicyId: 'test-policy', routes: [{ moduleId: 'test-module', alias: 'primary', expectedBindingVersion: null }] }),
  });
  const handler = createTenantCreateApiHandlers(service).post_api_v1_tenants;
  const key = `tenant-create-${suffix}`;
  const request = (requestId: string, name = 'New tenant', idempotencyKey = key) => handler({ operationId: 'post_api_v1_tenants', actor, requestId,
    path: {}, headers: { 'Idempotency-Key': idempotencyKey }, body: { name, isolationMode: 'SHARED' } });

  const created = await request(`tenant-create-request-${suffix}`);
  assert.equal(created.status, 201);
  const tenant = created.body as { id: string; version: number; localState: string; provisioningState: string };
  assert.equal(tenant.version, 2);
  assert.equal(tenant.localState, 'INACTIVE');
  assert.equal(tenant.provisioningState, 'PROVISIONING');
  const replay = await request(`tenant-create-replay-${suffix}`);
  assert.deepEqual(replay.body, created.body);
  await assert.rejects(request(`tenant-create-conflict-${suffix}`, 'Changed name'), /IDEMPOTENCY_CONFLICT/);
  const independent = await request(`tenant-create-independent-${suffix}`, 'New tenant', `tenant-create-independent-${suffix}`);
  assert.notEqual((independent.body as { id: string }).id, tenant.id);

  const rows = await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.tenant WHERE id=$1) AS tenants,
    (SELECT array_agg(version::int ORDER BY version) FROM foundation.provisioning_plan WHERE tenant_id=$1) AS plan_versions,
    (SELECT array_agg(plan_version::int ORDER BY id) FROM foundation.workflow WHERE tenant_id=$1 AND type='PROVISION' AND state='PENDING') AS workflow_plan_versions`, [tenant.id]);
  assert.deepEqual(rows.rows[0], { tenants: 1, plan_versions: [1], workflow_plan_versions: [1] });
  const audits = await fixture.pool.query(`SELECT action,aggregate_id,request_id FROM foundation.audit
    WHERE (aggregate_id=$1 AND action IN ('tenant.create','tenant.provisioning-plan.put'))
      OR (aggregate_id=(SELECT id FROM foundation.workflow WHERE tenant_id=$1 AND type='PROVISION') AND action='tenant.provision.request')
    ORDER BY action`, [tenant.id]);
  assert.equal(audits.rowCount, 3);
  assert.ok(audits.rows.every(row => row.request_id === `tenant-create-request-${suffix}`));

  const concurrentKey = `tenant-create-concurrent-${suffix}`;
  const [concurrentA, concurrentB] = await Promise.all([
    request(`tenant-create-concurrent-a-${suffix}`, 'Concurrent tenant', concurrentKey),
    request(`tenant-create-concurrent-b-${suffix}`, 'Concurrent tenant', concurrentKey),
  ]);
  assert.deepEqual(concurrentA.body, concurrentB.body);
  const concurrentTenantId = (concurrentA.body as { id: string }).id;
  const concurrentCounts = await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.tenant WHERE id=$1) AS tenants,
    (SELECT array_agg(version::int ORDER BY version) FROM foundation.provisioning_plan WHERE tenant_id=$1) AS plan_versions,
    (SELECT array_agg(plan_version::int ORDER BY id) FROM foundation.workflow WHERE tenant_id=$1 AND type='PROVISION') AS workflow_plan_versions`, [concurrentTenantId]);
  assert.deepEqual(concurrentCounts.rows[0], { tenants: 1, plan_versions: [1], workflow_plan_versions: [1] });
  const concurrentEvents=await fixture.pool.query(`SELECT action,request_id FROM foundation.audit WHERE
    (aggregate_id=$1 AND action IN ('tenant.create','tenant.provisioning-plan.put')) OR
    (aggregate_id=(SELECT id FROM foundation.workflow WHERE tenant_id=$1 AND type='PROVISION') AND action='tenant.provision.request')`,[concurrentTenantId]);
  assert.equal(concurrentEvents.rowCount,3);
  assert.ok(concurrentEvents.rows.every(row=>["tenant-create-concurrent-a-"+suffix,"tenant-create-concurrent-b-"+suffix].includes(row.request_id)));

  const failFunction = `tenant_create_outbox_failure_${suffix}`;
  const failTrigger = `tenant_create_outbox_failure_${suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${failFunction}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN IF NEW.type='tenant.created' THEN RAISE EXCEPTION 'forced tenant create rollback'; END IF; RETURN NEW; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${failTrigger} BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.${failFunction}()`);
  const failedKey = `tenant-create-rollback-${suffix}`;
  const beforeRollbackCounts=await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.tenant) AS tenants,
    (SELECT count(*)::int FROM foundation.tenant_closure) AS closures,
    (SELECT count(*)::int FROM foundation.provisioning_plan) AS plans,
    (SELECT count(*)::int FROM foundation.provisioning_plan_current) AS current_plans,
    (SELECT count(*)::int FROM foundation.workflow) AS workflows,
    (SELECT count(*)::int FROM foundation.audit) AS audits,
    (SELECT count(*)::int FROM foundation.outbox) AS events,
    (SELECT count(*)::int FROM foundation.idempotency) AS idempotency`);
  try {
    await assert.rejects(request(`tenant-create-rollback-request-${suffix}`, 'Rollback tenant', failedKey), /forced tenant create rollback/);
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${failTrigger} ON foundation.outbox`);
    await fixture.pool.query(`DROP FUNCTION foundation.${failFunction}()`);
  }
  const afterRollbackCounts=await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.tenant) AS tenants,
    (SELECT count(*)::int FROM foundation.tenant_closure) AS closures,
    (SELECT count(*)::int FROM foundation.provisioning_plan) AS plans,
    (SELECT count(*)::int FROM foundation.provisioning_plan_current) AS current_plans,
    (SELECT count(*)::int FROM foundation.workflow) AS workflows,
    (SELECT count(*)::int FROM foundation.audit) AS audits,
    (SELECT count(*)::int FROM foundation.outbox) AS events,
    (SELECT count(*)::int FROM foundation.idempotency) AS idempotency`);
  assert.deepEqual(afterRollbackCounts.rows,beforeRollbackCounts.rows,'failed outbox write leaves no tenant, closure, plan, workflow, audit, event, or idempotency residue');
  const rollbackRows = await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.tenant WHERE name='Rollback tenant') AS tenants,
    (SELECT count(*)::int FROM foundation.provisioning_plan WHERE created_by=$1 AND request_id=$2) AS plans,
    (SELECT count(*)::int FROM foundation.idempotency WHERE subject_id=$1 AND scope='tenant.create' AND operation='create-and-provision' AND key=$3) AS claims`,
    [subjectId, `tenant-create-rollback-request-${suffix}`, failedKey]);
  assert.deepEqual(rollbackRows.rows[0], { tenants: 0, plans: 0, claims: 0 });
});

test('created provisioning job blocks a revoked initiator, then an authorized handoff lets a fresh successor complete it', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  const initiatorId = `handoff-initiator-${suffix}`;
  const administratorId = `handoff-admin-${suffix}`;
  const successorId = `handoff-successor-${suffix}`;
  const contextTenantId = `handoff-context-${suffix}`;
  for (const subjectId of [initiatorId, administratorId, successorId]) await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'Handoff context','ACTIVE','READY','SHARED',1)`, [contextTenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [contextTenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['tenant:create-root','tenant:provision'],false,'ACTIVE',1),
          ($3,$4,'PLATFORM',NULL,ARRAY['tenant:provision'],false,'ACTIVE',1),
          ($5,$6,'PLATFORM',NULL,ARRAY['tenant:provision','module-route:manage'],false,'ACTIVE',1)`,
  [`handoff-create-grant-${suffix}`,initiatorId,`handoff-admin-grant-${suffix}`,administratorId,
    `handoff-successor-grant-${suffix}`,successorId]);
  const moduleId = `handoff-module-${suffix}`;
  await fixture.pool.query("INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code,service_name) VALUES('MODULE',$1,$1,$1,'ACTIVE',1,$1,$1)", [moduleId]);

  const contextFactory = new TenantContextFactory(identity, { async assertCanSelect() {} });
  const initiatorCredential = await identity.issueSession(initiatorId, 60_000);
  const initiator = await contextFactory.create(initiatorCredential, contextTenantId);
  const createService = new PgTenantCreateProvisioningService(fixture.pool, {
    clock: { now: () => new Date().toISOString() },
    planFactory: () => ({ targetKind: 'CREATE_NEW', providerId: 'postgres', targetRef: 'handoff-target',
      migrationPolicyId: 'handoff-policy', routes: [{ moduleId, alias: 'primary', expectedBindingVersion: null }] }),
  });
  const response = await createTenantCreateApiHandlers(createService).post_api_v1_tenants({
    operationId: 'post_api_v1_tenants', actor: initiator, requestId: `handoff-create-request-${suffix}`, path: {},
    headers: { 'Idempotency-Key': `handoff-create-key-${suffix}` },
    body: { name: 'Handoff tenant', isolationMode: 'SHARED' },
  });
  // 租户资源在提交后立即存在，开通作为持久workflow排队；该canonical操作返回201，而非异步操作202。
  assert.equal(response.status, 201);
  const tenant = response.body as { id: string };
  const workflowRow = await fixture.pool.query<{ id: string; initiator_subject_id: string; authorized_subject_id: string; plan_version: number }>(
    "SELECT id,initiator_subject_id,authorized_subject_id,plan_version::int AS plan_version FROM foundation.workflow WHERE tenant_id=$1 AND type='PROVISION'",
    [tenant.id]);
  assert.equal(workflowRow.rowCount, 1);
  const workflow = workflowRow.rows[0]!;
  assert.deepEqual({ initiator: workflow.initiator_subject_id, authorized: workflow.authorized_subject_id, planVersion: workflow.plan_version },
    { initiator: initiatorId, authorized: initiatorId, planVersion: 1 });

  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [initiatorId]);
  const providerCalls: string[] = [];
  const provider: ProvisioningResourceProvider = {
    async create() { providerCalls.push('CREATE'); return { status: 'CONFIRMED', resourceRef: 'handoff-created-resource',
      ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'opaque-runtime-secret' as OpaqueSecretRef, receiptRef: 'created' }; },
    async lookup() { providerCalls.push('LOOKUP'); return { status: 'CONFIRMED', resourceRef: 'handoff-created-resource',
      ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'opaque-runtime-secret' as OpaqueSecretRef, receiptRef: 'looked-up' }; },
    async adopt() { providerCalls.push('ADOPT'); return { status: 'CONFIRMED', resourceRef: 'handoff-adopted-resource',
      ownership: 'ADOPTED_EXTERNAL', runtimeSecretRef: 'opaque-runtime-secret' as OpaqueSecretRef, receiptRef: 'adopted' }; },
    async applyApprovedMigrations() { providerCalls.push('MIGRATE'); return { status: 'CONFIRMED', receiptRef: 'migrated' }; },
    async verify() { providerCalls.push('VERIFY'); return {
      status: 'CONFIRMED', receiptRef: 'verified', proof: { schemaVersion: 1, runtimeRole: `runtime_handoff_${suffix}` },
    }; },
  };
  const workflowService = new PgProvisioningWorkflowService(fixture.pool, {
    provider, clock: { now: () => new Date().toISOString() }, nextId: randomUUID, leaseMs: 60_000,
  });
  assert.deepEqual(await workflowService.runNext(initiator, workflow.id, `initiator-worker-${suffix}`), { status: 'BLOCKED_AUTH' });
  assert.deepEqual(providerCalls, []);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.workflow WHERE id=$1', [workflow.id])).rows[0]?.state, 'BLOCKED_AUTH');

  const adminCredential = await identity.issueSession(administratorId, 60_000);
  const administrator = await contextFactory.create(adminCredential, tenant.id);
  const handoff = await new PgProvisioningHandoffService(fixture.pool).handoff(administrator, workflow.id, successorId);
  assert.deepEqual(handoff, { status: 'HANDED_OFF', authorizedSubjectId: successorId, handoffVersion: 1 });
  const successorCredential = await identity.issueSession(successorId, 60_000);
  const successor = await contextFactory.create(successorCredential, tenant.id);
  const workerId = `handoff-worker-${suffix}`;
  assert.deepEqual(await workflowService.runNext(successor, workflow.id, workerId), { status: 'STEP_COMPLETED', step: 'CREATE' });
  assert.deepEqual(await workflowService.runNext(successor, workflow.id, workerId), { status: 'STEP_COMPLETED', step: 'MIGRATE' });
  assert.deepEqual(await workflowService.runNext(successor, workflow.id, workerId), { status: 'STEP_COMPLETED', step: 'VERIFY' });
  assert.deepEqual(await workflowService.runNext(successor, workflow.id, workerId), { status: 'COMPLETE' });
  assert.deepEqual(providerCalls, ['CREATE', 'MIGRATE', 'VERIFY']);

  const terminal = await fixture.pool.query<{ tenant_state: string; provisioning_state: string; workflow_state: string;
    authorized_subject_id: string; initiator_subject_id: string; owner: string | null; lease_until: Date | null; handoff_version: number }>(
    `SELECT t.local_state AS tenant_state,t.provisioning_state,w.state AS workflow_state,w.authorized_subject_id,
      w.initiator_subject_id,w.owner,w.lease_until,w.handoff_version::int AS handoff_version
     FROM foundation.tenant t JOIN foundation.workflow w ON w.tenant_id=t.id WHERE w.id=$1`, [workflow.id]);
  assert.deepEqual(terminal.rows, [{ tenant_state: 'ACTIVE', provisioning_state: 'READY', workflow_state: 'COMPLETE',
    authorized_subject_id: successorId, initiator_subject_id: initiatorId, owner: null, lease_until: null, handoff_version: 1 }]);
  const handoffAudit = await fixture.pool.query<{ actor_id: string; action: string; aggregate_version: number }>(
    "SELECT actor_id,action,aggregate_version FROM foundation.audit WHERE aggregate_id=$1 AND action='tenant.provision.handoff'", [workflow.id]);
  const handoffOutbox = await fixture.pool.query<{ aggregate_version: number; type: string; payload: Record<string, unknown> }>(
    "SELECT aggregate_version,type,payload FROM foundation.outbox WHERE aggregate_id=$1 AND type='tenant.provision.handed_off'", [workflow.id]);
  assert.deepEqual(handoffAudit.rows, [{ actor_id: administratorId, action: 'tenant.provision.handoff', aggregate_version: 3 }]);
  assert.deepEqual(handoffOutbox.rows, [{ aggregate_version: 3, type: 'tenant.provision.handed_off', payload: { workflowId: workflow.id,
    tenantId: tenant.id, authorizedSubjectId: successorId, handoffVersion: 1 } }]);
});
