import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { TenantError } from '@ts-foundation/tenant-core';
import type { ProvisioningResource } from '@ts-foundation/tenant-core';
import { PgProvisioningCompletionService, PgRoutePublisher, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import type { Pool } from 'pg';
import { PgProvisioningResourceUnitOfWork } from '../../packages/tenant-postgres/src/provisioning-resource-unit-of-work.js';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/uow.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

async function setup(options: { parentReady?: boolean; credential?: boolean; resourceStatus?: string; expectedBindingVersion?: number | null; leaseValid?: boolean; workflowStep?: 'VERIFY' | 'COMPLETE'; proof?: Record<string, string | number | boolean | null> } = {}) {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const tenantId = `completion-${suffix}`;
  const parentId = options.parentReady === undefined ? null : `parent-${suffix}`;
  const subjectId = `completion-admin-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, tenantId);
  if (parentId) await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'parent',$2,$3,'SHARED',1)",
    [parentId, options.parentReady ? 'ACTIVE' : 'INACTIVE', options.parentReady ? 'READY' : 'PROVISIONING']);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$2,'target','INACTIVE','PROVISIONING', 'SHARED',2)", [tenantId,parentId]);
  if (parentId) await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($1,$2,1),($2,$2,0)', [parentId,tenantId]);
  else await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code,service_name) VALUES('MODULE',$1,$1,$1,'ACTIVE',1,$1,$1)", [`module-${suffix}`]);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',ARRAY['tenant:provision','module-route:manage'],false,'ACTIVE',1)", [`admin-${suffix}`,subjectId]);
  const routes = [{ moduleId: `module-${suffix}`, alias: 'primary', expectedBindingVersion: options.expectedBindingVersion ?? null }];
  await fixture.pool.query("INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at) VALUES($1,1,'CREATE_NEW','postgres','profile-test','tenant-schema-v1',$2::jsonb,$3,$4,now())", [tenantId,JSON.stringify(routes),subjectId,`plan-${suffix}`]);
  await fixture.pool.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,1)', [tenantId]);
  const workflowId = `workflow-${suffix}`;
  const lease = { id: workflowId, owner: 'runner', attempt: 1 } as const;
  await fixture.pool.query("INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,owner,lease_until,initiator_subject_id,authorized_subject_id,handoff_version,plan_version) VALUES($1,$2,'PROVISION','RUNNING',$5,1,'runner',$3,$4,$4,0,1)", [workflowId,tenantId,new Date(Date.now()+(options.leaseValid === false ? -60_000 : 60_000)),subjectId,options.workflowStep ?? 'COMPLETE']);
  const resourceStatus = options.resourceStatus ?? (options.credential === false ? 'PENDING' : 'VERIFIED');
  const pending = resourceStatus === 'PENDING';
  const createIntent = resourceStatus === 'RESOURCE_CONFIRMED';
  const resourceStep = pending || resourceStatus === 'RESOURCE_CONFIRMED' ? 'CREATE' : resourceStatus === 'MIGRATED' ? 'MIGRATE' : 'VERIFY';
  const initialStatus = pending ? 'PENDING' : resourceStatus === 'RESOURCE_CONFIRMED' ? 'PENDING' : resourceStatus === 'MIGRATED' ? 'MIGRATING' : 'VERIFYING';
  const proof = options.proof ?? (resourceStatus === 'VERIFIED' ? { schemaVersion: 1, runtimeRole: `runtime_${suffix}` } : {});
  await fixture.pool.query("INSERT INTO foundation.provisioning_resource(workflow_id,operation_key,tenant_id,plan_version,provider_id,target_ref,target_kind,step,attempt,sequence,resource_ref,ownership,status,outcome,runtime_secret_ref,proof,version) VALUES($1,$2,$3,1,'postgres','profile-test','CREATE_NEW',$4,1,1,$5,$6,$7,NULL,$8,$9::jsonb,1)",
    [workflowId,`op-${suffix}`,tenantId,resourceStep,pending || createIntent ? null : 'database-ref',pending || createIntent ? null : 'CREATED_BY_JOB',initialStatus,pending || createIntent ? null : `secret-ref-${suffix}`,JSON.stringify(proof)]);
  if (!pending) {
    await fixture.pool.query('UPDATE foundation.provisioning_resource SET status=$2,outcome=$3,resource_ref=$4,ownership=$5,runtime_secret_ref=$6,version=2 WHERE workflow_id=$1',
      [workflowId,resourceStatus,resourceStatus === 'UNKNOWN' ? 'UNKNOWN' : 'CONFIRMED',createIntent ? 'database-ref' : pending ? null : 'database-ref',createIntent ? 'CREATED_BY_JOB' : pending ? null : 'CREATED_BY_JOB',createIntent ? `secret-ref-${suffix}` : pending ? null : `secret-ref-${suffix}`]);
  }
  const service = (pool: Pool = fixture.pool) => new PgProvisioningCompletionService(pool);
  return { tenantId,parentId,subjectId,actor,workflowId,lease,service,routes };
}

test('completion requires workflow COMPLETE and verified provider proof before publishing routes', async () => {
  const cases = [
    { resourceStatus: 'RESOURCE_CONFIRMED' },
    { resourceStatus: 'MIGRATED' },
    { resourceStatus: 'VERIFIED', workflowStep: 'VERIFY' as const },
    { resourceStatus: 'VERIFIED', proof: {} },
  ];
  for (const options of cases) {
    const state = await setup(options);
    await assert.rejects(state.service().complete(state.actor,state.workflowId,1,state.lease),
      (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
    assert.equal((await fixture.pool.query('SELECT provisioning_state FROM foundation.tenant WHERE id=$1',[state.tenantId])).rows[0]?.provisioning_state,'PROVISIONING');
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.data_route r JOIN foundation.datasource_binding b ON b.id=r.binding_id WHERE b.tenant_id=$1',[state.tenantId])).rows[0]?.n,0);
  }
});

test('current handed-off subject completes with its exact live lease', async () => {
  const state = await setup();
  const successorId = `successor-${state.tenantId}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(successorId);
  const credential = await identity.issueSession(successorId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, state.tenantId);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',ARRAY['tenant:provision','module-route:manage'],false,'ACTIVE',1)", [`successor-grant-${state.tenantId}`,successorId]);
  await fixture.pool.query("UPDATE foundation.workflow SET authorized_subject_id=$1,handoff_version=1 WHERE id=$2", [successorId,state.workflowId]);

  const result = await state.service().complete(actor,state.workflowId,1,state.lease);
  assert.equal(result.status,'COMPLETE');
});

test('completion rejects an old attempt after worker takeover', async () => {
  const state = await setup();
  await fixture.pool.query("UPDATE foundation.workflow SET owner='replacement-worker',attempt=2,lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1", [state.workflowId]);
  await assert.rejects(state.service().complete(state.actor,state.workflowId,1,state.lease),
    (error: unknown) => error instanceof TenantError && error.code === 'LEASE_LOST');
  assert.equal((await fixture.pool.query('SELECT provisioning_state FROM foundation.tenant WHERE id=$1',[state.tenantId])).rows[0]?.provisioning_state,'PROVISIONING');
});

async function failWrite(table: string, operation: 'INSERT' | 'UPDATE') {
  const suffix = randomUUID().replaceAll('-', '');
  const fn = `completion_fail_${suffix}`;
  const trigger = `completion_fail_${suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected completion write failure' USING ERRCODE='P0001'; END $f$`);
  await fixture.pool.query(`CREATE TRIGGER ${trigger} BEFORE ${operation} ON foundation.${table} FOR EACH ROW EXECUTE FUNCTION foundation.${fn}()`);
  return async () => { await fixture.pool.query(`DROP TRIGGER ${trigger} ON foundation.${table}`); await fixture.pool.query(`DROP FUNCTION foundation.${fn}()`); };
}

test('completion atomically publishes exact routes, binds only the opaque secret ref, activates the tenant, and replays safely', async () => {
  const { tenantId,workflowId,actor,lease,service } = await setup();
  const result = await service().complete(actor,workflowId,1,lease);
  assert.equal(result.status,'COMPLETE');
  const state = await fixture.pool.query<{local_state:string;provisioning_state:string;version:number}>('SELECT local_state,provisioning_state,version FROM foundation.tenant WHERE id=$1',[tenantId]);
  assert.deepEqual(state.rows[0],{local_state:'ACTIVE',provisioning_state:'READY',version:3});
  const joined = await fixture.pool.query<{source_id:string;secret_ref:string;route_version:number;binding_version:number}>('SELECT b.source_id,s.secret_ref,r.version AS route_version,b.version AS binding_version FROM foundation.datasource_binding b JOIN foundation.secret_binding s ON s.owner_kind=\'DATASOURCE_SOURCE\' AND s.owner_id=b.source_id JOIN foundation.data_route r ON r.binding_id=b.id WHERE b.tenant_id=$1',[tenantId]);
  assert.equal(joined.rowCount,1);
  assert.equal(joined.rows[0]!.secret_ref.startsWith('secret-ref-'),true);
  assert.equal(joined.rows[0]!.route_version,1);
  const again = await service().complete(actor,workflowId,1,lease);
  assert.equal(again.status,'REPLAYED');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1',[tenantId])).rows[0]!.n,1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1',[tenantId])).rows[0]!.n,1);
});

test('resource, credential, authorization, lease, binding-version, and parent readiness failures fail closed', async () => {
  const unknown = await setup({ resourceStatus:'UNKNOWN' });
  await assert.rejects(unknown.service().complete(unknown.actor,unknown.workflowId,1,unknown.lease), (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  const noCredential = await setup({ credential:false });
  await assert.rejects(noCredential.service().complete(noCredential.actor,noCredential.workflowId,1,noCredential.lease), (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  const revoked = await setup();
  await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['module-route:manage'] WHERE subject_id=$1",[revoked.subjectId]);
  await assert.rejects(revoked.service().complete(revoked.actor,revoked.workflowId,1,revoked.lease), (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  const routePermissionRevoked = await setup();
  await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['tenant:provision'] WHERE subject_id=$1",[routePermissionRevoked.subjectId]);
  await assert.rejects(routePermissionRevoked.service().complete(routePermissionRevoked.actor,routePermissionRevoked.workflowId,1,routePermissionRevoked.lease), (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  const expiredLease = await setup({ leaseValid:false });
  await assert.rejects(expiredLease.service().complete(expiredLease.actor,expiredLease.workflowId,1,expiredLease.lease), (error: unknown) => error instanceof TenantError && error.code === 'LEASE_LOST');
  const absentExpectedBinding = await setup({ expectedBindingVersion:1 });
  await assert.rejects(absentExpectedBinding.service().complete(absentExpectedBinding.actor,absentExpectedBinding.workflowId,1,absentExpectedBinding.lease), (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  const stale = await setup({ expectedBindingVersion:2 });
  await fixture.pool.query("INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version) VALUES($1,$2,$3,'primary',NULL,'TENANT_FIRST',false,'ACTIVE',1)", [`binding-${stale.tenantId}`,stale.tenantId,stale.routes[0]!.moduleId]);
  await assert.rejects(stale.service().complete(stale.actor,stale.workflowId,1,stale.lease), (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  const parent = await setup({ parentReady:false });
  await assert.rejects(parent.service().complete(parent.actor,parent.workflowId,1,parent.lease), (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
});

test('an already published route to a different physical source is rejected for M11 and remains untouched', async () => {
  const state = await setup({ expectedBindingVersion:1 });
  const sourceId = `old-source-${state.tenantId}`;
  const bindingId = `old-binding-${state.tenantId}`;
  const routeId = `old-route-${state.tenantId}`;
  await fixture.pool.query("INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured) VALUES('DATASOURCE',$1,'SOURCE','old-source',$1,'ACTIVE',1,'postgres',true)",[sourceId]);
  await fixture.pool.query("INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version) VALUES($1,$2,$3,'primary',NULL,'TENANT_FIRST',false,'ACTIVE',1)",[bindingId,state.tenantId,state.routes[0]!.moduleId]);
  await fixture.pool.query("INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version) VALUES($1,$2,1,$3,'TENANT_DEFAULT',1)",[routeId,bindingId,sourceId]);
  await assert.rejects(state.service().complete(state.actor,state.workflowId,1,state.lease),(error:unknown)=>error instanceof TenantError&&error.code==='CONFLICT');
  assert.deepEqual((await fixture.pool.query('SELECT id,source_id,version FROM foundation.data_route WHERE binding_id=$1',[bindingId])).rows,[{id:routeId,source_id:sourceId,version:1}]);
  assert.equal((await fixture.pool.query('SELECT provisioning_state FROM foundation.tenant WHERE id=$1',[state.tenantId])).rows[0]?.provisioning_state,'PROVISIONING');
});

test('simultaneous completion calls serialize to one versioned commit and one safe replay', async () => {
  const state = await setup();
  const service = state.service();
  const results = await Promise.all([
    service.complete(state.actor,state.workflowId,1,state.lease),
    service.complete(state.actor,state.workflowId,1,state.lease),
  ]);
  assert.deepEqual(results.map(result=>result.status).sort(),['COMPLETE','REPLAYED']);
  assert.equal((await fixture.pool.query('SELECT version FROM foundation.tenant WHERE id=$1',[state.tenantId])).rows[0]?.version,3);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1',[state.tenantId])).rows[0]?.n,1);
});

test('resource ledger cannot append a new step after finalization has completed the workflow', async () => {
  const state = await setup();
  await state.service().complete(state.actor,state.workflowId,1,state.lease);
  const row: ProvisioningResource = Object.freeze({ workflowId:state.workflowId,tenantId:state.tenantId,planVersion:1,
    step:'CREATE',attempt:1,sequence:2,operationKey:`after-complete-${state.workflowId}`,providerId:'postgres',targetRef:'profile-test',
    targetKind:'CREATE_NEW',status:'PENDING',outcome:null,resourceRef:null,ownership:null,receiptRef:null,runtimeSecretRef:null,
    proof:Object.freeze({}),version:1,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString() });
  const resources = new PgProvisioningResourceUnitOfWork(new PgUnitOfWork(fixture.pool));
  await assert.rejects(resources.transaction(tx=>tx.resources.create(row,state.actor.subjectId,{ id:state.workflowId,owner:'worker',attempt:1 })),(error:unknown)=>error instanceof TenantError&&error.code==='CONFLICT');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.provisioning_resource WHERE workflow_id=$1',[state.workflowId])).rows[0]?.n,1);
});

test('route administration racing completion serializes without deadlock or a mixed published source', async () => {
  const state = await setup({ expectedBindingVersion:1 });
  const moduleId = state.routes[0]!.moduleId;
  const sourceId = `fallback-source-${state.tenantId}`;
  const fallbackTenant = `fallback-tenant-${state.tenantId}`;
  const bindingId = `exact-binding-${state.tenantId}`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'fallback','ACTIVE','READY','SHARED',1)",[fallbackTenant]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[fallbackTenant]);
  await fixture.pool.query("INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured) VALUES('DATASOURCE',$1,'SOURCE','fallback',$1,'ACTIVE',1,'postgres',true)",[sourceId]);
  await fixture.pool.query("INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version) VALUES($1,$2,$3,'primary',NULL,'TENANT_FIRST',false,'ACTIVE',1),($4,$5,$3,'primary',$6,'TENANT_FIRST',true,'ACTIVE',1)",
    [bindingId,state.tenantId,moduleId,`fallback-binding-${state.tenantId}`,fallbackTenant,sourceId]);
  const publisher = new PgRoutePublisher(fixture.pool);
  const outcomes = await Promise.allSettled([
    state.service().complete(state.actor,state.workflowId,1,state.lease),
    publisher.publish(state.actor,{tenantId:state.tenantId,moduleId,alias:'primary'}),
  ]);
  assert.equal(outcomes.filter(item=>item.status==='fulfilled').length,1);
  assert.equal(outcomes.filter(item=>item.status==='rejected').length,1);
  const tenantState = (await fixture.pool.query<{provisioning_state:string}>('SELECT provisioning_state FROM foundation.tenant WHERE id=$1',[state.tenantId])).rows[0]?.provisioning_state;
  const routeSource = (await fixture.pool.query<{source_id:string}>('SELECT r.source_id FROM foundation.data_route r JOIN foundation.datasource_binding b ON b.id=r.binding_id WHERE b.tenant_id=$1',[state.tenantId])).rows[0]?.source_id;
  if (tenantState === 'READY') assert.notEqual(routeSource,sourceId);
  else { assert.equal(tenantState,'PROVISIONING'); assert.equal(routeSource,sourceId); }
});

test('every completion write failure rolls back source, secret, binding, route, tenant, workflow, audit, and outbox', async () => {
  const cases: readonly [string,'INSERT'|'UPDATE'][] = [['registry_node','INSERT'],['secret_binding','INSERT'],['datasource_binding','INSERT'],['data_route','INSERT'],['tenant','UPDATE'],['workflow','UPDATE'],['audit','INSERT'],['outbox','INSERT']];
  for (const [table,operation] of cases) {
    const state = await setup();
    const remove = await failWrite(table,operation);
    try { await assert.rejects(state.service().complete(state.actor,state.workflowId,1,state.lease)); }
    finally { await remove(); }
    const expectedSourceId = `source-${createHash('sha256').update([state.workflowId,1].join('\0')).digest('hex').slice(0,32)}`;
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.registry_node WHERE category='DATASOURCE' AND id=$1",[expectedSourceId])).rows[0]!.n,0);
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1",[expectedSourceId])).rows[0]!.n,0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.datasource_binding WHERE tenant_id=$1',[state.tenantId])).rows[0]!.n,0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.data_route r JOIN foundation.datasource_binding b ON b.id=r.binding_id WHERE b.tenant_id=$1',[state.tenantId])).rows[0]!.n,0);
    assert.equal((await fixture.pool.query("SELECT local_state,provisioning_state FROM foundation.tenant WHERE id=$1",[state.tenantId])).rows[0]?.provisioning_state,'PROVISIONING');
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.workflow WHERE id=$1',[state.workflowId])).rows[0]?.state,'RUNNING');
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1',[state.tenantId])).rows[0]!.n,0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1',[state.tenantId])).rows[0]!.n,0);
  }
});
