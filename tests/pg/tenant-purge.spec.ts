import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgBusinessPermitService, PgSessionIdentityAdapter, PgTenantLifecycleService } from '@ts-foundation/tenant-postgres';
import { TenantError } from '@ts-foundation/tenant-core';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import type { TenantPurgeProviders } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { createPgFixture } from './fixture.js';

test('tenant description length migration does not block legacy data but rejects new oversized values', async () => {
  const legacy = await createPgFixture('063-tenant-description-limit.sql');
  try {
    const description = 'x'.repeat(2_001);
    await legacy.pool.query(`INSERT INTO foundation.tenant(id,name,description,local_state,provisioning_state,isolation_mode,version)
      VALUES('legacy-long-description','legacy',$1,'ACTIVE','READY','SHARED',1)`, [description]);
    await legacy.pool.query(readFileSync('packages/tenant-postgres/migrations/063-tenant-description-limit.sql', 'utf8'));
    const constraint = await legacy.pool.query<{ convalidated: boolean }>(`SELECT convalidated FROM pg_constraint
      WHERE conrelid='foundation.tenant'::regclass AND conname='tenant_description_max_length'`);
    assert.deepEqual(constraint.rows, [{ convalidated: false }]);
    await assert.rejects(legacy.pool.query(`INSERT INTO foundation.tenant(id,name,description,local_state,provisioning_state,isolation_mode,version)
      VALUES('new-long-description','new',$1,'ACTIVE','READY','SHARED',1)`, [description]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  } finally { await legacy.close(); }
});

test('tenant purge sets the scoped config-write flag under its exclusive tenant-tree lock', () => {
  const source = readFileSync('packages/tenant-postgres/src/tenant-purge-workflow-repository.ts', 'utf8');
  const lease = source.slice(source.indexOf('private async withLease'));
  assert.ok(lease.indexOf('lockTree()') >= 0 && lease.indexOf('lockTree()') < lease.indexOf('work(query'));
  const configFlag = source.indexOf("set_config('foundation.config_service_write','on',true)");
  const configMutation = source.indexOf("DELETE FROM foundation.secret_binding b WHERE b.owner_kind='CONFIG_NODE'");
  assert.ok(configFlag >= 0 && configFlag < configMutation);
});

const fixture = await createPgFixture();
after(() => fixture.close());

test('053 migrates a legacy PENDING purge receipt to UNKNOWN and recovery performs lookup only', async () => {
  const legacy = await createPgFixture('053-purge-effect-dispatch-state.sql');
  try {
    const suffix = randomUUID().replaceAll('-','');
    const tenantId = `purge-legacy-pending-${suffix}`;
    const subjectId = `purge-legacy-operator-${suffix}`;
    const identity = new PgSessionIdentityAdapter(legacy.pool);
    await identity.registerSubject(subjectId);
    await legacy.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES($1,'legacy pending receipt','INACTIVE','READY','SHARED',1)`,[tenantId]);
    await legacy.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
    await legacy.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
      VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:restore','tenant:purge'],false,'ACTIVE',1)`,
    [`purge-legacy-admin-${suffix}`,subjectId]);
    const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} })
      .create(await identity.issueSession(subjectId,60_000),tenantId);
    let executeCalls = 0;
    const service = new PgTenantLifecycleService(legacy.pool,{ retention:{ async getRetentionMs(){return 0;} },
      providers:{moduleHooks:provider(),dataCleanup:{
        async lookup(){return {status:'NOT_FOUND'};},
        async execute(){executeCalls++;return {status:'CONFIRMED',receiptReference:'should-not-run-before-upgrade'};},
      },secretCleanup:provider(),dataProviderId:'tenant-data',secretProviderId:'tenant-secrets'},
      clock:{now:()=>new Date().toISOString()} });
    const archived = await service.archive(actor,tenantId,1);
    const confirmation = await service.preparePurge(actor,tenantId,archived.version);
    let request = await confirmPurgeWithToken(service,actor,confirmation);
    if(request.status==='PENDING') request=await confirmPurgeWithToken(service,actor,confirmation);
    const lease = await service.claimPurge(actor,request.workflowId,`legacy-worker-${suffix}`,60_000);
    assert.ok(lease);
    assert.equal(await service.runOnePurgeStep(actor,lease!),'STEP_COMPLETED');
    await assert.rejects(service.runOnePurgeStep(actor,lease!),{code:'23514'},
      'the pre-053 status constraint must prevent durable DISPATCHING and leave PENDING committed');
    assert.deepEqual((await legacy.pool.query('SELECT status,version::int AS version FROM foundation.tenant_purge_step_receipt WHERE workflow_id=$1',
      [request.workflowId])).rows,[{status:'PENDING',version:1}]);
    assert.equal(executeCalls,0);

    await legacy.pool.query(readFileSync('packages/tenant-postgres/migrations/053-purge-effect-dispatch-state.sql','utf8'));
    assert.deepEqual((await legacy.pool.query('SELECT status,version::int AS version FROM foundation.tenant_purge_step_receipt WHERE workflow_id=$1',
      [request.workflowId])).rows,[{status:'UNKNOWN',version:2}]);
    await legacy.pool.query("UPDATE foundation.tenant_purge_workflow SET lease_until=clock_timestamp()-interval '1 second',version=version+1 WHERE workflow_id=$1",
      [request.workflowId]);

    let lookupCalls = 0;
    const recoveredService = new PgTenantLifecycleService(legacy.pool,{ retention:{ async getRetentionMs(){return 0;} },
      providers:{
        moduleHooks:provider(), secretCleanup:provider(), dataProviderId:'tenant-data', secretProviderId:'tenant-secrets',
        dataCleanup:{
          async lookup(_actor,_workflow,target,_stepKey,operationKey,providerId,_lease) {
            void [_actor,_workflow,_lease];
            assert.deepEqual(target,{mode:'SHARED_TENANT_SCOPE'});
            assert.equal(operationKey,`tenant-purge:${request.workflowId}:data:tenant-scope`);
            assert.equal(providerId,'tenant-data');
            lookupCalls++;
            return {status:'CONFIRMED',receiptReference:'reconciled-legacy-operation'};
          },
          async execute(){executeCalls++;return {status:'CONFIRMED',receiptReference:'must-not-dispatch'};},
        },
      }, clock:{now:()=>new Date().toISOString()} });
    const successor = await recoveredService.claimPurge(actor,request.workflowId,`legacy-successor-${suffix}`,60_000);
    assert.ok(successor);
    assert.equal(await recoveredService.runOnePurgeStep(actor,successor!), 'STEP_COMPLETED');
    assert.equal(lookupCalls,1);
    assert.equal(executeCalls,0,'recovery after migration must not issue execute for an ambiguous legacy receipt');
    assert.deepEqual((await legacy.pool.query(`SELECT status,receipt_reference FROM foundation.tenant_purge_step_receipt
      WHERE workflow_id=$1 AND step_key='data:tenant-scope'`,[request.workflowId])).rows,
    [{status:'CONFIRMED',receipt_reference:'reconciled-legacy-operation'}]);
    assert.equal((await legacy.pool.query('SELECT step FROM foundation.tenant_purge_workflow WHERE workflow_id=$1',
      [request.workflowId])).rows[0]?.step,'SECRET_CLEANUP');
  } finally {
    await legacy.close();
  }
});

function confirmPurgeWithToken(service: PgTenantLifecycleService, actor: Parameters<PgTenantLifecycleService['confirmPurge']>[0],
  confirmation: { readonly confirmationId: string; readonly tenantId: string; readonly expectedTenantVersion: number }) {
  return service.confirmPurge(actor, confirmation.confirmationId, {
    tenantId: confirmation.tenantId, expectedTenantVersion: confirmation.expectedTenantVersion,
  });
}

test('expired purge confirmation is not consumed when the application clock lags PostgreSQL', async () => {
  const suffix=randomUUID().replaceAll('-','');
  const tenantId=`purge-clock-skew-${suffix}`;
  const subjectId=`purge-clock-skew-operator-${suffix}`;
  const identity=new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'clock skew expiry','INACTIVE','READY','SHARED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:restore','tenant:purge'],false,'ACTIVE',1)`,
  [`purge-clock-skew-admin-${suffix}`,subjectId]);
  const actor=await new TenantContextFactory(identity,{async assertCanSelect(){}})
    .create(await identity.issueSession(subjectId,60_000),tenantId);
  const applicationNow=Date.now()-24*60*60*1000;
  const service=new PgTenantLifecycleService(fixture.pool,{retention:{async getRetentionMs(){return 0;}},
    providers:{moduleHooks:provider(),dataCleanup:dataProvider(),secretCleanup:provider(),
      dataProviderId:'tenant-data',secretProviderId:'tenant-secrets'},
    clock:{now:()=>new Date(applicationNow).toISOString()}});
  const archived=await service.archive(actor,tenantId,1);
  const confirmation=await service.preparePurge(actor,tenantId,archived.version);
  await fixture.pool.query(`UPDATE foundation.tenant_purge_confirmation
    SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,[confirmation.confirmationId]);
  const expiry=(await fixture.pool.query<{expires_at:Date;db_now:Date}>(
    'SELECT expires_at,clock_timestamp() AS db_now FROM foundation.tenant_purge_confirmation WHERE id=$1',
    [confirmation.confirmationId])).rows[0]!;
  assert.ok(expiry.expires_at.getTime()<=expiry.db_now.getTime(),'confirmation must be expired by PostgreSQL');
  assert.ok(expiry.expires_at.getTime()>applicationNow,'the lagging application clock must still consider it valid');

  await assert.rejects(service.confirmPurge(actor,confirmation.confirmationId,
    {tenantId,expectedTenantVersion:archived.version}),{code:'CONFLICT'});
  assert.equal((await fixture.pool.query('SELECT consumed_workflow_id FROM foundation.tenant_purge_confirmation WHERE id=$1',
    [confirmation.confirmationId])).rows[0]?.consumed_workflow_id,null);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_purge_workflow WHERE confirmation_id=$1',
    [confirmation.confirmationId])).rows[0]?.n,0);
  assert.equal((await fixture.pool.query('SELECT local_state FROM foundation.tenant WHERE id=$1',[tenantId])).rows[0]?.local_state,'ARCHIVED');
});

test('restore is blocked while a consumed confirmation has a pending purge workflow', async () => {
  const suffix=randomUUID().replaceAll('-','');
  const tenantId=`purge-restore-race-${suffix}`;
  const subjectId=`purge-restore-race-operator-${suffix}`;
  const functionName=`test_block_purge_${suffix}`;
  const triggerName=`test_block_purge_${suffix}`;
  const identity=new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'purge restore reservation','INACTIVE','READY','SHARED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:restore','tenant:purge'],false,'ACTIVE',1)`,
  [`purge-restore-race-admin-${suffix}`,subjectId]);
  const actor=await new TenantContextFactory(identity,{async assertCanSelect(){}})
    .create(await identity.issueSession(subjectId,60_000),tenantId);
  const service=new PgTenantLifecycleService(fixture.pool,{retention:{async getRetentionMs(){return 0;}},
    providers:{moduleHooks:provider(),dataCleanup:dataProvider(),secretCleanup:provider(),dataProviderId:'tenant-data',secretProviderId:'tenant-secrets'},
    clock:{now:()=>new Date().toISOString()}});
  const archived=await service.archive(actor,tenantId,1);
  const moduleId=`purge-restore-module-${suffix}`;
  const sourceId=`purge-restore-source-${suffix}`;
  const bindingId=`purge-restore-binding-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code)
    VALUES('MODULE',$1,$1,$1,'ACTIVE',1,$1)`,[moduleId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
    VALUES('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true)`,[sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
    VALUES($1,$2,$3,'primary',$4,'TENANT_FIRST',true,'ACTIVE',1)`,[bindingId,tenantId,moduleId,sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
    VALUES($1,$2,1,$3,'EXACT',1)`,[`purge-restore-route-${suffix}`,bindingId,sourceId]);
  const confirmation=await service.preparePurge(actor,tenantId,archived.version);

  await fixture.pool.query(`CREATE FUNCTION foundation.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $block$
    BEGIN IF NEW.local_state='PURGING' THEN RAISE EXCEPTION 'injected purge-start failure'; END IF; RETURN NEW; END $block$`);
  await fixture.pool.query(`CREATE TRIGGER ${triggerName} BEFORE UPDATE OF local_state ON foundation.tenant
    FOR EACH ROW EXECUTE FUNCTION foundation.${functionName}()`);
  try {
    await assert.rejects(confirmPurgeWithToken(service,actor,confirmation));
  } finally {
    await fixture.pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON foundation.tenant`);
    await fixture.pool.query(`DROP FUNCTION IF EXISTS foundation.${functionName}()`);
  }

  assert.deepEqual((await fixture.pool.query(`SELECT state FROM foundation.tenant_purge_workflow WHERE confirmation_id=$1`,
    [confirmation.confirmationId])).rows,[{state:'PENDING'}]);
  await assert.rejects(service.restore(actor,tenantId,archived.version),{code:'CONFLICT'});
  assert.equal((await fixture.pool.query('SELECT local_state FROM foundation.tenant WHERE id=$1',[tenantId])).rows[0]?.local_state,'ARCHIVED');
});

test('purge confirmations, secret snapshots and tombstones cannot cross tenant identities', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantA = `purge-ref-a-${suffix}`;
  const tenantB = `purge-ref-b-${suffix}`;
  const confirmationA = `purge-confirm-a-${suffix}`;
  const confirmationB = `purge-confirm-b-${suffix}`;
  const workflowId = `purge-ref-workflow-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'purge ref A','INACTIVE','READY','SHARED',1),($2,'purge ref B','INACTIVE','READY','SHARED',1)`,[tenantA,tenantB]);
  for (const [id,tenantId,subject,session] of [
    [confirmationA,tenantA,`subject-a-${suffix}`,`session-a-${suffix}`],
    [confirmationB,tenantB,`subject-b-${suffix}`,`session-b-${suffix}`],
  ] as const) {
    await fixture.pool.query(`INSERT INTO foundation.tenant_purge_confirmation
      (id,tenant_id,actor_subject_id,actor_session_ref,expected_tenant_version,expires_at)
      VALUES($1,$2,$3,$4,1,clock_timestamp()+interval '1 hour')`,[id,tenantId,subject,session]);
  }
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,initiator_subject_id,authorized_subject_id)
    VALUES($1,$2,'TENANT_PURGE','PENDING','CHECK_CHILDREN',$3,$3)`,[workflowId,tenantB,`subject-b-${suffix}`]);

  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.tenant_purge_workflow(workflow_id,tenant_id,confirmation_id,
    initiator_subject_id,initiator_session_ref,authorized_subject_id,module_hooks,expected_tenant_version,state,step)
    VALUES($1,$2,$3,$4,$5,$4,'[]',1,'PENDING','CHECK_CHILDREN')`,
  [workflowId,tenantB,confirmationA,`subject-a-${suffix}`,`session-a-${suffix}`]),{code:'23503'});

  await fixture.pool.query(`INSERT INTO foundation.tenant_purge_workflow(workflow_id,tenant_id,confirmation_id,
    initiator_subject_id,initiator_session_ref,authorized_subject_id,module_hooks,expected_tenant_version,state,step)
    VALUES($1,$2,$3,$4,$5,$4,'[]',1,'PENDING','CHECK_CHILDREN')`,
  [workflowId,tenantB,confirmationB,`subject-b-${suffix}`,`session-b-${suffix}`]);
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.tenant_purge_secret_snapshot
    (workflow_id,tenant_id,owner_kind,owner_id,owner_slot,secret_ref) VALUES($1,$2,'CONFIG_NODE','foreign-config','value','opaque-ref')`,
  [workflowId,tenantA]),{code:'23503'});
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.tenant_purge_tombstone
    (tenant_id,workflow_id,tombstoned_at,final_tenant_version) VALUES($1,$2,clock_timestamp(),1)`,
  [tenantA,workflowId]),{code:'23503'});
});

test('purge snapshot keeps a source-secret owner bound after all datasource routes are inactive', async () => {
  const suffix=randomUUID().replaceAll('-','');
  const tenantId=`purge-source-snapshot-${suffix}`;
  const workflowId=`purge-source-workflow-${suffix}`;
  const confirmationId=`purge-source-confirm-${suffix}`;
  const subjectId=`purge-source-subject-${suffix}`;
  const sessionRef=`purge-source-session-${suffix}`;
  const sourceId=`purge-source-node-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'purged source owner','PURGED','READY','DEDICATED',1)`,[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,initiator_subject_id,authorized_subject_id)
    VALUES($1,$2,'TENANT_PURGE','COMPLETE','COMPLETE',$3,$3)`,[workflowId,tenantId,subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.tenant_purge_confirmation
    (id,tenant_id,actor_subject_id,actor_session_ref,expected_tenant_version,expires_at,consumed_workflow_id)
    VALUES($1,$2,$3,$4,1,clock_timestamp(),$5)`,[confirmationId,tenantId,subjectId,sessionRef,workflowId]);
  await fixture.pool.query(`INSERT INTO foundation.tenant_purge_workflow(workflow_id,tenant_id,confirmation_id,
    initiator_subject_id,initiator_session_ref,authorized_subject_id,module_hooks,expected_tenant_version,state,step)
    VALUES($1,$2,$3,$4,$5,$4,'[]',1,'COMPLETE','COMPLETE')`,[workflowId,tenantId,confirmationId,subjectId,sessionRef]);
  await fixture.pool.query(`INSERT INTO foundation.security_freeze(tenant_id,mode,purge_workflow_id)
    VALUES($1,'ALL_FROZEN',$2)`,[tenantId,workflowId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
    VALUES('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true)`,[sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
    VALUES('DATASOURCE_SOURCE',$1,'runtime','opaque-source-secret',1)`,[sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.tenant_purge_secret_snapshot
    (workflow_id,tenant_id,owner_kind,owner_id,owner_slot,source_provider_id,secret_ref)
    VALUES($1,$2,'PROVISIONING_DATASOURCE_SOURCE',$3,'runtime','postgres','opaque-source-secret')`,[workflowId,tenantId,sourceId]);

  await assert.rejects(fixture.pool.query(`DELETE FROM foundation.secret_binding
    WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1 AND owner_slot='runtime'`,[sourceId]),{code:'23514'});
  assert.equal((await fixture.pool.query(`SELECT 1 FROM foundation.secret_binding
    WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1 AND owner_slot='runtime'`,[sourceId])).rowCount,1);
});

test('061 upgrades an existing source-secret guard to use the persisted purge snapshot', async () => {
  const legacy=await createPgFixture('061-purge-source-secret-snapshot-guard.sql');
  try {
    const suffix=randomUUID().replaceAll('-','');
    const tenantId=`purge-source-upgrade-${suffix}`;
    const workflowId=`purge-source-upgrade-workflow-${suffix}`;
    const confirmationId=`purge-source-upgrade-confirm-${suffix}`;
    const subjectId=`purge-source-upgrade-subject-${suffix}`;
    const sessionRef=`purge-source-upgrade-session-${suffix}`;
    const sourceId=`purge-source-upgrade-node-${suffix}`;
    await legacy.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES($1,'purged source owner','PURGED','READY','DEDICATED',1)`,[tenantId]);
    await legacy.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,initiator_subject_id,authorized_subject_id)
      VALUES($1,$2,'TENANT_PURGE','COMPLETE','COMPLETE',$3,$3)`,[workflowId,tenantId,subjectId]);
    await legacy.pool.query(`INSERT INTO foundation.tenant_purge_confirmation
      (id,tenant_id,actor_subject_id,actor_session_ref,expected_tenant_version,expires_at,consumed_workflow_id)
      VALUES($1,$2,$3,$4,1,clock_timestamp(),$5)`,[confirmationId,tenantId,subjectId,sessionRef,workflowId]);
    await legacy.pool.query(`INSERT INTO foundation.tenant_purge_workflow(workflow_id,tenant_id,confirmation_id,
      initiator_subject_id,initiator_session_ref,authorized_subject_id,module_hooks,expected_tenant_version,state,step)
      VALUES($1,$2,$3,$4,$5,$4,'[]',1,'COMPLETE','COMPLETE')`,[workflowId,tenantId,confirmationId,subjectId,sessionRef]);
    await legacy.pool.query(`INSERT INTO foundation.security_freeze(tenant_id,mode,purge_workflow_id)
      VALUES($1,'ALL_FROZEN',$2)`,[tenantId,workflowId]);
    await legacy.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
      VALUES('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true)`,[sourceId]);
    await legacy.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
      VALUES('DATASOURCE_SOURCE',$1,'runtime','opaque-source-secret',1)`,[sourceId]);
    await legacy.pool.query(`INSERT INTO foundation.tenant_purge_secret_snapshot
      (workflow_id,tenant_id,owner_kind,owner_id,owner_slot,source_provider_id,secret_ref)
      VALUES($1,$2,'PROVISIONING_DATASOURCE_SOURCE',$3,'runtime','postgres','opaque-source-secret')`,[workflowId,tenantId,sourceId]);

    await legacy.pool.query(`DELETE FROM foundation.secret_binding
      WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1 AND owner_slot='runtime'`,[sourceId]);
    const ownerVersion=(await legacy.pool.query<{version:number}>('SELECT version FROM foundation.registry_node WHERE category=\'DATASOURCE\' AND id=$1',[sourceId])).rows[0]?.version;
    assert.ok(ownerVersion);
    await legacy.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
      VALUES('DATASOURCE_SOURCE',$1,'runtime','opaque-source-secret', $2)`,[sourceId,ownerVersion]);
    await legacy.pool.query(readFileSync('packages/tenant-postgres/migrations/061-purge-source-secret-snapshot-guard.sql','utf8'));
    await assert.rejects(legacy.pool.query(`DELETE FROM foundation.secret_binding
      WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1 AND owner_slot='runtime'`,[sourceId]),{code:'23514'});
  } finally { await legacy.close(); }
});

test('PG purge freezes, executes fixed steps, and commits a non-reusable tombstone', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `purge-tenant-${suffix}`;
  const subjectId = `purge-operator-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'tenant before purge','INACTIVE','READY','SHARED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:restore','tenant:purge'],false,'ACTIVE',1)`,[`purge-admin-${suffix}`,subjectId]);
  const credential = await identity.issueSession(subjectId,60_000);
  const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} }).create(credential,tenantId);
  const providers: TenantPurgeProviders = {
    moduleHooks: provider(), dataCleanup: dataProvider(), secretCleanup: provider(),
    dataProviderId: 'tenant-data', secretProviderId: 'tenant-secrets',
  };
  const service = new PgTenantLifecycleService(fixture.pool,{ retention: { async getRetentionMs() { return 0; } }, providers,
    clock: { now: () => new Date().toISOString() } });

  const archived = await service.archive(actor,tenantId,1);
  assert.equal(archived.localState,'ARCHIVED');
  const purgeRequestId = `purge-request-${suffix}`;
  const confirmation = await service.preparePurge(actor,tenantId,archived.version,purgeRequestId);
  const confirmationRequest = {tenantId,expectedTenantVersion:archived.version,requestId:purgeRequestId};
  let request = await service.confirmPurge(actor,confirmation.confirmationId,confirmationRequest);
  if (request.status==='PENDING') request = await service.confirmPurge(actor,confirmation.confirmationId,confirmationRequest);
  assert.ok(['STARTED','REPLAYED'].includes(request.status));
  const workflowRequest = await fixture.pool.query<{ request_id: string | null }>('SELECT request_id FROM foundation.workflow WHERE id=$1',[request.workflowId]);
  assert.equal(workflowRequest.rows[0]?.request_id,purgeRequestId);
  // 模拟request_id字段尚未回填的历史工作流，终态必须靠同一workflow的请求outbox关联恢复。
  await fixture.pool.query('UPDATE foundation.workflow SET request_id=NULL WHERE id=$1',[request.workflowId]);
  const lease = await service.claimPurge(actor,request.workflowId,'purge-worker',60_000);
  assert.ok(lease);
  for (let step=0;step<6;step++) {
    const result = await service.runOnePurgeStep(actor,lease!);
    if (result==='COMPLETE') break;
    assert.equal(result,'STEP_COMPLETED');
  }
  const tenant = (await fixture.pool.query<{ local_state: string; name: string }>(
    'SELECT local_state,name FROM foundation.tenant WHERE id=$1',[tenantId])).rows[0];
  assert.deepEqual(tenant,{ local_state:'PURGED', name:'[PURGED]' });
  const tombstone = await fixture.pool.query('SELECT 1 FROM foundation.tenant_purge_tombstone WHERE tenant_id=$1',[tenantId]);
  assert.equal(tombstone.rowCount,1);
  const completionAudit = await fixture.pool.query<{ request_id: string }>(`SELECT request_id FROM foundation.audit
    WHERE aggregate_id=$1 AND action='tenant.purged'`,[`tenant:${tenantId}`]);
  assert.deepEqual(completionAudit.rows.map(row => row.request_id),[purgeRequestId]);
  await assert.rejects(service.claimPurge(actor,request.workflowId,'purge-stale-worker',60_000));
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'reused tenant id','INACTIVE','READY','SHARED',1)`,[tenantId]), {code:'23505'});
  const stepEvents = await fixture.pool.query<{ versions:number[]; count:string }>(`SELECT count(*)::text AS count,
    array_agg(aggregate_version::int ORDER BY aggregate_version) AS versions FROM foundation.outbox
    WHERE aggregate_id=$1 AND type='tenant.purge.step_completed'`,[request.workflowId]);
  assert.equal(stepEvents.rows[0]?.count,'2');
  assert.deepEqual(stepEvents.rows[0]?.versions,[1,2]);
  const stepAudit = await fixture.pool.query<{request_id:string;action:string}>(`SELECT request_id,action FROM foundation.audit
    WHERE aggregate_id=$1 AND action='tenant.purge.step_completed' ORDER BY occurred_at,event_id`,[request.workflowId]);
  assert.deepEqual(stepAudit.rows,[
    {request_id:purgeRequestId,action:'tenant.purge.step_completed'},
    {request_id:purgeRequestId,action:'tenant.purge.step_completed'},
  ]);
  const freeze = await fixture.pool.query<{ mode: string; purge_workflow_id: string }>(
    'SELECT mode,purge_workflow_id FROM foundation.security_freeze WHERE tenant_id=$1',[tenantId]);
  assert.deepEqual(freeze.rows[0],{ mode:'ALL_FROZEN', purge_workflow_id:request.workflowId });
});

test('T41 purge persists a blocker, drains an existing READ permit, then freezes new reads', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `purge-drain-tenant-${suffix}`;
  const subjectId = `purge-drain-operator-${suffix}`;
  const grantId = `purge-drain-grant-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'tenant before purge drain','ACTIVE','READY','SHARED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:deactivate','tenant:archive','tenant:purge'],false,'ACTIVE',1)`,
  [`purge-drain-admin-${suffix}`,subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.membership(tenant_id,subject_id,state,version)
    VALUES($1,$2,'ACTIVE',1)`,[tenantId,subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.access_grant
    (id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by)
    VALUES($1,$2,$3,'reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',
      clock_timestamp()+interval '1 hour','ACTIVE',1,$2)`,[grantId,subjectId,tenantId]);
  const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} })
    .create(await identity.issueSession(subjectId,60_000),tenantId);
  let cleanupCalls = 0;
  const cleanupProvider = {
    async lookup() { cleanupCalls++; return {status:'NOT_FOUND' as const}; },
    async execute() { cleanupCalls++; return {status:'CONFIRMED' as const,receiptReference:`purge-drain-${suffix}`}; },
  };
  const lifecycle = new PgTenantLifecycleService(fixture.pool,{retention:{async getRetentionMs(){return 0;}},
    providers:{moduleHooks:cleanupProvider,dataCleanup:cleanupProvider,secretCleanup:cleanupProvider,
      dataProviderId:'purge-drain-data',secretProviderId:'purge-drain-secret'},
    clock:{now:()=>new Date().toISOString()},lockTimeoutMs:250});
  const permits = new PgBusinessPermitService(fixture.pool,{lockTimeoutMs:2_000});
  let signalReadStarted!: () => void;
  let releaseRead!: () => void;
  const readStarted = new Promise<void>(resolve => { signalReadStarted=resolve; });
  const readMayFinish = new Promise<void>(resolve => { releaseRead=resolve; });
  const oldRead = permits.runAuthorizedOperation(actor,{targetTenantId:tenantId,resource:'reports',action:'read'},'READ',async () => {
    signalReadStarted();
    await readMayFinish;
    return 'read-finished';
  });
  await readStarted;

  try {
    const deactivated = await lifecycle.deactivate(actor,tenantId,1,`purge-drain-deactivate-${suffix}`);
    const archived = await lifecycle.archive(actor,tenantId,deactivated.version,`purge-drain-archive-${suffix}`);
    const confirmation = await lifecycle.preparePurge(actor,tenantId,archived.version,`purge-drain-prepare-${suffix}`);
    const confirmOptions = {tenantId,expectedTenantVersion:archived.version,requestId:`purge-drain-confirm-${suffix}`};
    const pending = await lifecycle.confirmPurge(actor,confirmation.confirmationId,confirmOptions);
    assert.equal(pending.status,'PENDING','purge must remain pending while the older READ owns its permit');
    assert.deepEqual((await fixture.pool.query(`SELECT state FROM foundation.security_intent
      WHERE kind='TENANT' AND target_id=$1 AND operation='TENANT_PURGE'`,[tenantId])).rows,[{state:'PENDING'}]);
    assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1',[tenantId])).rowCount,0,
      'destructive cleanup must not be marked ready before the old permit drains');

    const barrier = new PgSecurityBarrier(fixture.pool);
    await assert.rejects(barrier.acquire(actor,
      {targetTenantId:tenantId,resource:'reports',action:'read'},'READ',async () => ({
        ancestorIds:[tenantId],grantIds:[],treeVersion:1,routeVersion:null,
      })),error => error instanceof TenantError && error.code==='SECURITY_PENDING');
    // 直接验证持久屏障；业务permit可能先因租户已停用而返回FORBIDDEN。
    assert.equal(cleanupCalls,0,'providers must not run while the older READ is still active');

    releaseRead();
    assert.equal(await oldRead,'read-finished');
    const resumed = await lifecycle.confirmPurge(actor,confirmation.confirmationId,confirmOptions);
    assert.equal(resumed.workflowId,pending.workflowId);
    assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[tenantId])).rows,
      [{mode:'ALL_FROZEN'}]);
    assert.deepEqual((await fixture.pool.query('SELECT local_state FROM foundation.tenant WHERE id=$1',[tenantId])).rows,
      [{local_state:'PURGING'}]);

    await assert.rejects(barrier.acquire(actor,
      {targetTenantId:tenantId,resource:'reports',action:'read'},'READ',async () => ({
        ancestorIds:[tenantId],grantIds:[],treeVersion:1,routeVersion:null,
      })),error => error instanceof TenantError && error.code==='TENANT_FROZEN');
    assert.equal(cleanupCalls,0,'no purge provider may run before a worker advances the frozen workflow');
  } finally {
    releaseRead();
    await oldRead.catch(() => undefined);
  }
});

test('purge step advancement rolls back when its base workflow cannot be fenced', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `purge-fence-tenant-${suffix}`;
  const subjectId = `purge-fence-operator-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'tenant before purge','INACTIVE','READY','SHARED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:restore','tenant:purge'],false,'ACTIVE',1)`,[`purge-fence-admin-${suffix}`,subjectId]);
  const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} }).create(await identity.issueSession(subjectId,60_000),tenantId);
  let initialDataExecuteCalls = 0;
  const service = new PgTenantLifecycleService(fixture.pool,{ retention:{ async getRetentionMs(){return 0;} },
    providers:{moduleHooks:provider(),dataCleanup:{
      async lookup(){return {status:'NOT_FOUND'};},
      async execute(){initialDataExecuteCalls++;return {status:'CONFIRMED',receiptReference:'already-executed'};},
    },secretCleanup:provider(),dataProviderId:'tenant-data',secretProviderId:'tenant-secrets'},
    clock:{now:()=>new Date().toISOString()} });
  const archived = await service.archive(actor,tenantId,1);
  const confirmation = await service.preparePurge(actor,tenantId,archived.version);
  let request = await confirmPurgeWithToken(service, actor, confirmation);
  if(request.status==='PENDING') request=await confirmPurgeWithToken(service, actor, confirmation);
  const lease = await service.claimPurge(actor,request.workflowId,'purge-fence-worker',60_000);
  assert.ok(lease);
  assert.equal(await service.runOnePurgeStep(actor,lease!), 'STEP_COMPLETED');
  const functionName = `purge_fence_${suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF OLD.id='${request.workflowId}' AND OLD.type='TENANT_PURGE' THEN RETURN NULL; END IF; RETURN NEW; END $$`);
  await fixture.pool.query(`CREATE TRIGGER ${functionName} BEFORE UPDATE ON foundation.workflow FOR EACH ROW EXECUTE FUNCTION foundation.${functionName}()`);
  try {
    await assert.rejects(service.runOnePurgeStep(actor,lease!), error => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
    assert.equal((await fixture.pool.query('SELECT step FROM foundation.tenant_purge_workflow WHERE workflow_id=$1',[request.workflowId])).rows[0]?.step,'DATA_CLEANUP');
    assert.equal((await fixture.pool.query("SELECT status FROM foundation.tenant_purge_step_receipt WHERE workflow_id=$1 AND step_key='data:tenant-scope'",
      [request.workflowId])).rows[0]?.status,'DISPATCHING');
    assert.equal(initialDataExecuteCalls,1,'provider succeeded before the transactional checkpoint failed');
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${functionName} ON foundation.workflow; DROP FUNCTION foundation.${functionName}()`);
  }

  await fixture.pool.query("UPDATE foundation.tenant_purge_workflow SET lease_until=clock_timestamp()-interval '1 second',version=version+1 WHERE workflow_id=$1",
    [request.workflowId]);
  let recoveryLookupCalls = 0;
  let recoveryExecuteCalls = 0;
  const recovered = new PgTenantLifecycleService(fixture.pool,{retention:{async getRetentionMs(){return 0;}},providers:{
    moduleHooks:provider(),secretCleanup:provider(),dataProviderId:'tenant-data',secretProviderId:'tenant-secrets',
    dataCleanup:{
      async lookup(){recoveryLookupCalls++;return {status:'NOT_FOUND'};},
      async execute(){recoveryExecuteCalls++;return {status:'CONFIRMED',receiptReference:'must-not-repeat'};},
    },
  },clock:{now:()=>new Date().toISOString()}});
  const successor = await recovered.claimPurge(actor,request.workflowId,`purge-fence-successor-${suffix}`,60_000);
  assert.ok(successor);
  assert.equal(await recovered.runOnePurgeStep(actor,successor!), 'UNKNOWN');
  assert.equal(recoveryLookupCalls,1,'the new service and lease must reconcile the persisted DISPATCHING operation');
  assert.equal(recoveryExecuteCalls,0,'a persisted DISPATCHING operation must never be dispatched again');
  assert.equal(initialDataExecuteCalls,1);
});

test('explicit retry after FAILED_NO_EFFECT rotates the provider operation key', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `purge-retry-${suffix}`;
  const subjectId = `purge-retry-operator-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'tenant purge retry','INACTIVE','READY','SHARED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:restore','tenant:purge'],false,'ACTIVE',1)`,[`purge-retry-admin-${suffix}`,subjectId]);
  const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} })
    .create(await identity.issueSession(subjectId,60_000),tenantId);
  const operationKeys: string[] = [];
  let cleanupCalls = 0;
  const providers: TenantPurgeProviders = {
    moduleHooks: {
      async lookup() { return { status:'NOT_FOUND' }; },
      async execute(_actor,_workflow,_stepKey,operationKey) {
        operationKeys.push(operationKey);
        return operationKeys.length===1 ? { status:'FAILED_NO_EFFECT' } : { status:'CONFIRMED',receiptReference:'retry-confirmed' };
      },
    },
    dataCleanup: {
      async lookup(_actor,_workflow,target,stepKey,operationKey,providerId,_lease) {
        void [_actor,_workflow,_lease];
        assert.deepEqual(target,{ mode:'SHARED_TENANT_SCOPE' });
        assert.equal(stepKey,'data:tenant-scope');
        assert.ok(operationKey);
        assert.equal(providerId,'tenant-data');
        return { status:'NOT_FOUND' };
      },
      async execute(_actor,_workflow,target,stepKey,operationKey,providerId,_lease) {
        void [_actor,_workflow,_lease];
        assert.deepEqual(target,{ mode:'SHARED_TENANT_SCOPE' });
        assert.equal(stepKey,'data:tenant-scope');
        assert.equal(providerId,'tenant-data');
        operationKeys.push(operationKey);
        cleanupCalls += 1;
        return cleanupCalls === 1 ? { status:'FAILED_NO_EFFECT' } : { status:'CONFIRMED',receiptReference:'retry-confirmed' };
      },
    },
    secretCleanup:provider(), dataProviderId:'tenant-data', secretProviderId:'tenant-secrets',
  };
  const service = new PgTenantLifecycleService(fixture.pool,{ retention:{ async getRetentionMs(){return 0;} },providers,
    clock:{now:()=>new Date().toISOString()} });
  const archived = await service.archive(actor,tenantId,1);
  const confirmation = await service.preparePurge(actor,tenantId,archived.version);
  let request = await confirmPurgeWithToken(service, actor, confirmation);
  if(request.status==='PENDING') request=await confirmPurgeWithToken(service, actor, confirmation);
  const firstLease = await service.claimPurge(actor,request.workflowId,'purge-retry-worker',60_000);
  assert.ok(firstLease);
  assert.equal(await service.runOnePurgeStep(actor,firstLease!), 'STEP_COMPLETED', 'empty module-hook phase advances to tenant data cleanup');
  assert.equal(await service.runOnePurgeStep(actor,firstLease!), 'FAILED');
  const failedEvent = await fixture.pool.query<{status:string}>(
    `SELECT payload->>'status' AS status FROM foundation.outbox WHERE type='tenant.purge.failed' AND payload->>'workflowId'=$1`,
    [request.workflowId]);
  assert.deepEqual(failedEvent.rows,[{status:'FAILED'}]);
  const retryLease = await service.retryFailedPurge(actor,request.workflowId,'purge-retry-worker',60_000);
  assert.ok(retryLease);
  assert.equal(await service.runOnePurgeStep(actor,retryLease!), 'STEP_COMPLETED');
  assert.equal(operationKeys.length,2);
  assert.notEqual(operationKeys[0],operationKeys[1]);
  const receipt = await fixture.pool.query<{operation_key:string;status:string}>(
    `SELECT operation_key,status FROM foundation.tenant_purge_step_receipt WHERE workflow_id=$1 AND step_key='data:tenant-scope'`,
    [request.workflowId]);
  assert.equal(receipt.rows[0]?.operation_key,operationKeys[1]);
  assert.equal(receipt.rows[0]?.status,'CONFIRMED');
});

test('dedicated tenant without CREATED_BY_JOB evidence fails closed before provider dispatch', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `purge-dedicated-${suffix}`;
  const subjectId = `purge-dedicated-operator-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'dedicated tenant','INACTIVE','READY','DEDICATED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:restore','tenant:purge'],false,'ACTIVE',1)`,[`purge-dedicated-admin-${suffix}`,subjectId]);
  const credential = await identity.issueSession(subjectId,60_000);
  const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} }).create(credential,tenantId);
  let dataProviderCalls = 0;
  const providers: TenantPurgeProviders = {
    moduleHooks: provider(),
    dataCleanup: {
      async lookup() { dataProviderCalls++; return { status:'NOT_FOUND' }; },
      async execute() { dataProviderCalls++; return { status:'CONFIRMED', receiptReference:'must-not-exist' }; },
    },
    secretCleanup: provider(), dataProviderId:'tenant-data', secretProviderId:'tenant-secrets',
  };
  const service = new PgTenantLifecycleService(fixture.pool,{ retention:{ async getRetentionMs() { return 0; } },providers,
    clock:{ now:()=>new Date().toISOString() } });
  const archived = await service.archive(actor,tenantId,1);
  const confirmation = await service.preparePurge(actor,tenantId,archived.version);
  let request = await confirmPurgeWithToken(service, actor, confirmation);
  if (request.status==='PENDING') request = await confirmPurgeWithToken(service, actor, confirmation);
  const lease = await service.claimPurge(actor,request.workflowId,'purge-dedicated-worker',60_000);
  assert.ok(lease);
  assert.equal(await service.runOnePurgeStep(actor,lease!), 'STEP_COMPLETED');
  await assert.rejects(service.runOnePurgeStep(actor,lease!),
    error => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal(dataProviderCalls,0);
  const state = (await fixture.pool.query<{ state:string; step:string }>(
    'SELECT state,step FROM foundation.tenant_purge_workflow WHERE workflow_id=$1',[request.workflowId])).rows[0];
  assert.deepEqual(state,{ state:'RUNNING',step:'DATA_CLEANUP' });
  const receipt = await fixture.pool.query('SELECT 1 FROM foundation.tenant_purge_step_receipt WHERE workflow_id=$1 AND step_key=$2',
    [request.workflowId,'data:tenant-scope']);
  assert.equal(receipt.rowCount,0);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.tenant_purge_tombstone WHERE tenant_id=$1',[tenantId])).rowCount,0);
});

test('dedicated cleanup receives an owned target only when the current completed proof and every active route match', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `purge-owned-${suffix}`;
  const subjectId = `purge-owned-operator-${suffix}`;
  const provisionWorkflowId = `provision-owned-${suffix}`;
  const moduleId = `purge-owned-module-${suffix}`;
  const bindingId = `purge-owned-binding-${suffix}`;
  const routeId = `purge-owned-route-${suffix}`;
  const planVersion = 1;
  const sourceId = `source-${createHash('sha256').update(`${provisionWorkflowId}\0${planVersion}`).digest('hex').slice(0,32)}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'owned dedicated tenant','INACTIVE','READY','DEDICATED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:restore','tenant:purge'],false,'ACTIVE',1)`,[`purge-owned-admin-${suffix}`,subjectId]);
  const tenantAdminId = `purge-owned-tenant-admin-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:read'],false,'ACTIVE',1)`,[tenantAdminId,subjectId,tenantId]);
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)",[tenantId,subjectId]);
  const tenantGrantId = `purge-owned-grant-${suffix}`;
  const destinationTenantId = `purge-owned-destination-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'active destination tenant','ACTIVE','READY','SHARED',1)`,[destinationTenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[destinationTenantId]);
  await fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
    valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'tenant',ARRAY['read'],false,clock_timestamp(),clock_timestamp()+interval '1 day','ACTIVE',1,$2)`,
    [tenantGrantId,subjectId,tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
    VALUES('MODULE',$1,NULL,$1,$1,'ACTIVE',1,NULL,NULL),('DATASOURCE',$2,'SOURCE',$2,$2,'ACTIVE',1,'postgres',true)`,[moduleId,sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at)
    VALUES($1,$2,'CREATE_NEW','postgres','owned-profile','tenant-schema-v1',$3::jsonb,$4,$5,clock_timestamp())`,
    [tenantId,planVersion,JSON.stringify([{moduleId,alias:'primary',expectedBindingVersion:null}]),subjectId,`owned-plan-${suffix}`]);
  await fixture.pool.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,$2)',[tenantId,planVersion]);
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,owner,lease_until,
      initiator_subject_id,authorized_subject_id,handoff_version,plan_version)
    VALUES($1,$2,'PROVISION','COMPLETE','COMPLETE',1,NULL,NULL,$3,$3,0,$4)`,
    [provisionWorkflowId,tenantId,subjectId,planVersion]);
  await fixture.pool.query(`INSERT INTO foundation.provisioning_resource(workflow_id,operation_key,tenant_id,plan_version,provider_id,
      target_ref,target_kind,step,attempt,sequence,resource_ref,ownership,status,outcome,receipt_ref,runtime_secret_ref,proof,version)
    VALUES($1,$2,$3,$4,'postgres','owned-profile','CREATE_NEW','VERIFY',1,1,'owned-resource','CREATED_BY_JOB',
      'VERIFYING',NULL,'owned-verify-receipt','runtime-secret-ref','{}',1)`,
    [provisionWorkflowId,`owned-verify-${suffix}`,tenantId,planVersion]);
  await fixture.pool.query("UPDATE foundation.provisioning_resource SET status='VERIFIED',outcome='CONFIRMED',version=2 WHERE workflow_id=$1",
    [provisionWorkflowId]);
  await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
    VALUES('DATASOURCE_SOURCE',$1,'password','vault-datasource-ref',1)`,[sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
    VALUES($1,$2,$3,'primary',$4,'TENANT_FIRST',false,'ACTIVE',1)`,[bindingId,tenantId,moduleId,sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
    VALUES($1,$2,1,$3,'TENANT_DEFAULT',1)`,[routeId,bindingId,sourceId]);
  const configScopeId = `TENANT:${tenantId}`;
  const configGroupId = `purge-config-group-${suffix}`;
  const configValueId = `purge-config-value-${suffix}`;
  const mappingId = `purge-mapping-${suffix}`;
  await fixture.pool.query("INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES($1,'TENANT',$2,1)",[configScopeId,tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting)
    VALUES($1,$2,NULL,'GROUP','Secrets','a','ACTIVE',1,NULL,NULL,NULL),
      ($3,$2,$1,'VALUE','Database secret','b','ACTIVE',1,'database','password','{"mode":"SET","value":null}'::jsonb)`,
    [configGroupId,configScopeId,configValueId]);
  await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
    VALUES('CONFIG_NODE',$1,'value','vault-config-ref',1)`,[configValueId]);
  await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version)
    VALUES($1,$2,'purge-test',$3,'ACTIVE',1)`,[mappingId,tenantId,`${mappingId}-external`]);
  await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
    VALUES('THIRD_PARTY_MAPPING',$1,'credential','vault-mapping-ref',1)`,[mappingId]);

  const credential = await identity.issueSession(subjectId,60_000);
  const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} }).create(credential,tenantId);
  const expectedTarget = {
    mode:'OWNED_DEDICATED_RESOURCE', provisioningWorkflowId:provisionWorkflowId, planVersion,
    providerId:'postgres', targetRef:'owned-profile', resourceRef:'owned-resource',
    receiptRef:'owned-verify-receipt', ownership:'CREATED_BY_JOB',
  } as const;
  const unauthorizedSubjectId = `purge-owned-outsider-${suffix}`;
  await identity.registerSubject(unauthorizedSubjectId);
  const unauthorizedCredential = await identity.issueSession(unauthorizedSubjectId,60_000);
  const unauthorizedActor = await new TenantContextFactory(identity,{ async assertCanSelect() {} }).create(unauthorizedCredential,tenantId);
  let dispatchedTarget: unknown;
  const secretTargets: unknown[] = [];
  const secretOperationKeys: string[] = [];
  let secretLookupCount = 0;
  const providers: TenantPurgeProviders = {
    moduleHooks: provider(),
    dataCleanup: {
      async lookup(_actor,_workflow,target) { dispatchedTarget=target; return {status:'NOT_FOUND'}; },
      async execute(_actor,_workflow,target,stepKey) {
        dispatchedTarget=target;
        return {status:'CONFIRMED',receiptReference:`receipt-${stepKey}`};
      },
    },
    secretCleanup:{
      async lookup(_actor,_workflow,_step,operationKey,_provider,_lease,target){
        secretTargets.push(target);secretOperationKeys.push(operationKey);secretLookupCount++;
        return {status:'CONFIRMED',receiptReference:'secret-cleanup-receipt'};
      },
      async execute(_actor,_workflow,_step,operationKey,_provider,_lease,target){
        secretTargets.push(target);secretOperationKeys.push(operationKey);
        return {status:'UNKNOWN'};
      },
    },dataProviderId:'tenant-data',secretProviderId:'tenant-secrets',
  };
  const observedSql: string[] = [];
  const observedPool = new Proxy(fixture.pool,{get(target,property){
    if(property==='connect') return async () => {
      const client=await target.connect();
      return new Proxy(client,{get(clientTarget,clientProperty){
        if(clientProperty==='query') return (...args: unknown[]) => {
          if(typeof args[0]==='string') observedSql.push(args[0]);
          return (clientTarget.query as (...queryArgs: unknown[]) => Promise<unknown>)(...args);
        };
        const value=Reflect.get(clientTarget,clientProperty,clientTarget);
        return typeof value==='function' ? value.bind(clientTarget) : value;
      }});
    };
    const value=Reflect.get(target,property,target);
    return typeof value==='function' ? value.bind(target) : value;
  }}) as Pool;
  const service = new PgTenantLifecycleService(observedPool,{retention:{async getRetentionMs(){return 0;}},providers,
    clock:{now:()=>new Date().toISOString()}});
  const archived = await service.archive(actor,tenantId,1);
  const confirmation = await service.preparePurge(actor,tenantId,archived.version);
  let request = await service.confirmPurge(actor,confirmation.confirmationId,{tenantId,
    expectedTenantVersion:confirmation.expectedTenantVersion,requestId:`purge-owned-confirm-${suffix}`});
  if(request.status==='PENDING') request=await service.confirmPurge(actor,confirmation.confirmationId,{tenantId,
    expectedTenantVersion:confirmation.expectedTenantVersion,requestId:`purge-owned-confirm-${suffix}`});
  const lease = await service.claimPurge(actor,request.workflowId,'purge-owned-worker',60_000);
  assert.ok(lease);
  const treeVersionBeforePurgeSteps = Number((await fixture.pool.query<{ version: number }>(
    'SELECT version::int FROM foundation.tree_version WHERE singleton')).rows[0]?.version);
  assert.equal(Number.isSafeInteger(treeVersionBeforePurgeSteps), true);
  const expectedPurgeTenantVersion = Number((await fixture.pool.query<{ expected_tenant_version: number }>(
    'SELECT expected_tenant_version FROM foundation.tenant_purge_workflow WHERE workflow_id=$1',[request.workflowId])).rows[0]?.expected_tenant_version);
  assert.equal(Number.isSafeInteger(expectedPurgeTenantVersion), true);
  await assert.rejects(fixture.pool.query("UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id=$1",[mappingId]),{code:'23514'});
  await assert.rejects(fixture.pool.query("UPDATE foundation.config_node SET version=version+1 WHERE id=$1",[configValueId]),{code:'23514'});
  await assert.rejects(fixture.pool.query("UPDATE foundation.secret_binding SET secret_ref='changed-during-purge' WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1",[sourceId]),{code:'23514'});
  await assert.rejects(fixture.pool.query('DELETE FROM foundation.datasource_binding WHERE id=$1',[bindingId]),{code:'23514'});
  await assert.rejects(fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)",[tenantId,subjectId]),{code:'23514'});
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
    valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'tenant',ARRAY['read'],false,clock_timestamp(),clock_timestamp()+interval '1 day','ACTIVE',1,$2)`,
    [`purge-frozen-grant-${suffix}`,subjectId,tenantId]),{code:'23514'});
  await assert.rejects(fixture.pool.query('UPDATE foundation.access_grant SET target_tenant_id=$1,version=version+1 WHERE id=$2',
    [destinationTenantId,tenantGrantId]),{code:'23514'},'a grant cannot escape a purging tenant by changing its target');
  await assert.rejects(fixture.pool.query('UPDATE foundation.administrator SET version=version+1 WHERE id=$1',[tenantAdminId]),{code:'23514'});
  const frozenControlWrites: Array<readonly [string, () => Promise<unknown>]> = [
    ['membership INSERT',()=>fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)",[tenantId,unauthorizedSubjectId])],
    ['membership UPDATE',()=>fixture.pool.query('UPDATE foundation.membership SET version=version+1 WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId])],
    ['membership DELETE',()=>fixture.pool.query('DELETE FROM foundation.membership WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId])],
    ['grant INSERT',()=>fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
      valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'tenant',ARRAY['read'],false,clock_timestamp(),clock_timestamp()+interval '1 day','ACTIVE',1,$2)`,
      [`purge-frozen-grant-insert-${suffix}`,subjectId,tenantId])],
    ['grant UPDATE',()=>fixture.pool.query('UPDATE foundation.access_grant SET version=version+1 WHERE id=$1',[tenantGrantId])],
    ['grant DELETE',()=>fixture.pool.query('DELETE FROM foundation.access_grant WHERE id=$1',[tenantGrantId])],
    ['administrator INSERT',()=>fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
      VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:read'],false,'ACTIVE',1)`,[`purge-frozen-admin-${suffix}`,unauthorizedSubjectId,tenantId])],
    ['administrator UPDATE',()=>fixture.pool.query('UPDATE foundation.administrator SET version=version+1 WHERE id=$1',[tenantAdminId])],
    ['administrator DELETE',()=>fixture.pool.query('DELETE FROM foundation.administrator WHERE id=$1',[tenantAdminId])],
    ['config node INSERT',()=>fixture.pool.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting)
      VALUES($1,$2,NULL,'GROUP','blocked','z','ACTIVE',1,NULL,NULL,NULL)`,[`purge-frozen-config-${suffix}`,configScopeId])],
    ['config node UPDATE',()=>fixture.pool.query('UPDATE foundation.config_node SET version=version+1 WHERE id=$1',[configValueId])],
    ['config node DELETE',()=>fixture.pool.query('DELETE FROM foundation.config_node WHERE id=$1',[configValueId])],
    ['config scope INSERT',()=>fixture.pool.query("INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES($1,'TENANT',$2,1)",[`purge-frozen-scope-${suffix}`,tenantId])],
    ['config scope UPDATE',()=>fixture.pool.query('UPDATE foundation.config_scope SET version=version+1 WHERE id=$1',[configScopeId])],
    ['config scope DELETE',()=>fixture.pool.query('DELETE FROM foundation.config_scope WHERE id=$1',[configScopeId])],
    ['secret binding INSERT',()=>fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
      VALUES('CONFIG_NODE',$1,'other-slot','vault-insert-ref',1)`,[configValueId])],
    ['secret binding UPDATE',()=>fixture.pool.query("UPDATE foundation.secret_binding SET secret_ref='blocked' WHERE owner_kind='CONFIG_NODE' AND owner_id=$1",[configValueId])],
    ['secret binding DELETE',()=>fixture.pool.query("DELETE FROM foundation.secret_binding WHERE owner_kind='CONFIG_NODE' AND owner_id=$1",[configValueId])],
    ['mapping INSERT',()=>fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version)
      VALUES($1,$2,'purge-blocked',$3,'ACTIVE',1)`,[`purge-frozen-mapping-${suffix}`,tenantId,`purge-frozen-mapping-${suffix}-external`])],
    ['mapping UPDATE',()=>fixture.pool.query('UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id=$1',[mappingId])],
    ['mapping DELETE',()=>fixture.pool.query('DELETE FROM foundation.third_party_tenant_mapping WHERE id=$1',[mappingId])],
    ['binding INSERT',()=>fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
      VALUES($1,$2,$3,'blocked',$4,'TENANT_FIRST',false,'ACTIVE',1)`,[`purge-frozen-binding-${suffix}`,tenantId,moduleId,sourceId])],
    ['binding UPDATE',()=>fixture.pool.query('UPDATE foundation.datasource_binding SET version=version+1 WHERE id=$1',[bindingId])],
    ['binding DELETE',()=>fixture.pool.query('DELETE FROM foundation.datasource_binding WHERE id=$1',[bindingId])],
    ['route INSERT',()=>fixture.pool.query(`INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
      VALUES($1,$2,1,$3,'TENANT_DEFAULT',1)`,[`purge-frozen-route-${suffix}`,bindingId,sourceId])],
    ['route UPDATE',()=>fixture.pool.query('UPDATE foundation.data_route SET version=version+1 WHERE id=$1',[routeId])],
    ['route DELETE',()=>fixture.pool.query('DELETE FROM foundation.data_route WHERE id=$1',[routeId])],
  ];
  for (const [label,write] of frozenControlWrites) {
    await assert.rejects(write(),error => {
      const pgError=error as {code?:string;message?:string};
      if(label==='config node DELETE') {
        return pgError.code==='23503' && pgError.message==='secret binding owner cannot be deleted while bindings exist';
      }
      return pgError.code==='23514';
    },`${label} must be rejected while PURGING`);
  }
  assert.equal(await service.runOnePurgeStep(actor,lease!),'STEP_COMPLETED');
  assert.equal(await service.runOnePurgeStep(actor,lease!),'STEP_COMPLETED');
  assert.deepEqual(dispatchedTarget,expectedTarget);
  observedSql.length=0;
  await assert.rejects(service.runOnePurgeStep(actor,null as never),
    error => error instanceof TenantError && error.code === 'INVALID_LEASE');
  await assert.rejects(service.runOnePurgeStep(unauthorizedActor,lease!),
    error => error instanceof TenantError && error.code === 'FORBIDDEN');
  assert.equal(secretTargets.length,0,'invalid lease and unauthorized actor must not read the frozen secret snapshot');
  assert.equal(observedSql.some(sql=>sql.includes('foundation.tenant_purge_secret_snapshot')),false,
    'invalid lease and unauthorized actor must not issue a secret snapshot query');
  assert.equal(await service.runOnePurgeStep(actor,lease!),'UNKNOWN');
  assert.equal(secretTargets.length,1,'the initial authorized attempt reads one frozen target before dispatch');
  const resumedLease = await service.resumeUnknownPurge(actor,request.workflowId,'purge-owned-recovery-worker',60_000);
  assert.ok(resumedLease);
  assert.equal(await service.runOnePurgeStep(actor,resumedLease!), 'STEP_COMPLETED',
    'UNKNOWN recovery must query the existing provider operation instead of executing it again');
  assert.equal(secretLookupCount,1);
  let purgeCompleted = false;
  for(let step=0;step<4;step++) {
    const result=await service.runOnePurgeStep(actor,resumedLease!);
    if(result==='COMPLETE') { purgeCompleted = true; break; }
    assert.equal(result,'STEP_COMPLETED');
  }
  assert.equal(purgeCompleted, true);
  const finalTenant = (await fixture.pool.query<{ id: string; local_state: string; name: string; description: string; order_key: string; parent_id: string | null; version: number }>(
    'SELECT id,local_state,name,description,order_key,parent_id,version::int FROM foundation.tenant WHERE id=$1',[tenantId])).rows[0];
  assert.deepEqual(finalTenant,{ id:tenantId,local_state:'PURGED',name:'[PURGED]',description:'',order_key:'[PURGED]',parent_id:null,version:expectedPurgeTenantVersion+2 });
  const tombstone = (await fixture.pool.query<{ tenant_id: string; workflow_id: string; final_tenant_version: number }>(
    'SELECT tenant_id,workflow_id,final_tenant_version::int FROM foundation.tenant_purge_tombstone WHERE tenant_id=$1',[tenantId])).rows[0];
  assert.deepEqual(tombstone,{ tenant_id:tenantId,workflow_id:request.workflowId,final_tenant_version:finalTenant?.version });
  const purgeWorkflow = (await fixture.pool.query<{ state: string; step: string }>(
    'SELECT state,step FROM foundation.tenant_purge_workflow WHERE workflow_id=$1',[request.workflowId])).rows[0];
  assert.deepEqual(purgeWorkflow,{ state:'COMPLETE',step:'COMPLETE' });
  const baseWorkflow = (await fixture.pool.query<{ type: string; state: string; step: string; tenant_id: string; request_id: string }>(
    'SELECT type,state,step,tenant_id,request_id FROM foundation.workflow WHERE id=$1',[request.workflowId])).rows[0];
  assert.equal(baseWorkflow?.type,'TENANT_PURGE');
  assert.equal(baseWorkflow?.state,'COMPLETE');
  assert.equal(baseWorkflow?.step,'COMPLETE');
  assert.equal(baseWorkflow?.tenant_id,tenantId);
  assert.equal(typeof baseWorkflow?.request_id,'string');
  assert.ok(baseWorkflow!.request_id.length>0);
  const purgeAudit = await fixture.pool.query<{ actor_id: string; aggregate_version: number; request_id: string }>(
    "SELECT actor_id,aggregate_version::int,request_id FROM foundation.audit WHERE aggregate_id=$1 AND action='tenant.purged'",[`tenant:${tenantId}`]);
  assert.deepEqual(purgeAudit.rows,[{ actor_id:subjectId,aggregate_version:finalTenant?.version,request_id:baseWorkflow!.request_id }]);
  const purgeOutbox = await fixture.pool.query<{ payload: unknown }>(
    "SELECT payload FROM foundation.outbox WHERE aggregate_id=$1 AND type='tenant.purged'",[`tenant:${tenantId}`]);
  assert.deepEqual(purgeOutbox.rows,[{ payload:{tenantId,workflowId:request.workflowId,version:finalTenant?.version} }]);
  const preservedProvisioning = await fixture.pool.query<{ workflow_count: number; plan_count: number; resource_count: number }>(`SELECT
    (SELECT count(*)::int FROM foundation.workflow WHERE id=$1 AND tenant_id=$2 AND type='PROVISION' AND state='COMPLETE') workflow_count,
    (SELECT count(*)::int FROM foundation.provisioning_plan WHERE tenant_id=$2 AND version=$3 AND target_ref='owned-profile') plan_count,
    (SELECT count(*)::int FROM foundation.provisioning_resource WHERE workflow_id=$1 AND status='VERIFIED' AND outcome='CONFIRMED' AND resource_ref='owned-resource') resource_count`,
    [provisionWorkflowId,tenantId,planVersion]);
  assert.deepEqual(preservedProvisioning.rows[0],{workflow_count:1,plan_count:1,resource_count:1});
  const treeVersionAfterPurgeSteps = Number((await fixture.pool.query<{ version: number }>(
    'SELECT version::int FROM foundation.tree_version WHERE singleton')).rows[0]?.version);
  assert.equal(treeVersionAfterPurgeSteps,treeVersionBeforePurgeSteps+1);
  const expectedSecretTarget = {tenantId,references:[
    {ownerKind:'CONFIG_NODE',ownerId:configValueId,ownerSlot:'value',secretRef:'vault-config-ref'},
    {ownerKind:'PROVISIONING_DATASOURCE_SOURCE',ownerId:sourceId,ownerSlot:'password',sourceProviderId:'postgres',secretRef:'vault-datasource-ref'},
    {ownerKind:'PROVISIONING_RUNTIME',ownerId:provisionWorkflowId,ownerSlot:'VERIFY:1',sourceProviderId:'postgres',secretRef:'runtime-secret-ref'},
    {ownerKind:'THIRD_PARTY_MAPPING',ownerId:mappingId,ownerSlot:'credential',secretRef:'vault-mapping-ref'},
  ]};
  assert.deepEqual(secretTargets,[expectedSecretTarget,expectedSecretTarget],
    'dispatch and UNKNOWN recovery must use the identical immutable tenant-bound secret snapshot');
  assert.equal(secretOperationKeys.length,2);
  assert.equal(secretOperationKeys[0],secretOperationKeys[1]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.config_scope WHERE id=$1',[configScopeId])).rowCount,0);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.config_node WHERE id=ANY($1::text[])',[ [configGroupId,configValueId] ])).rowCount,0);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.third_party_tenant_mapping WHERE id=$1',[mappingId])).rowCount,0);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.datasource_binding WHERE id=$1',[bindingId])).rowCount,0);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.data_route WHERE id=$1',[routeId])).rowCount,0);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.registry_reference WHERE reference_id=$1',[bindingId])).rowCount,0);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.secret_binding WHERE owner_id=ANY($1::text[])',[ [configValueId,mappingId] ])).rowCount,0);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1",[sourceId])).rowCount,0);
  assert.equal((await fixture.pool.query("SELECT secret_configured FROM foundation.registry_node WHERE category='DATASOURCE' AND id=$1",[sourceId])).rows[0]?.secret_configured,false);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.tenant_purge_secret_snapshot WHERE workflow_id=$1',[request.workflowId])).rowCount,0);
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id=$1 AND subject_id=$2",[tenantId,subjectId])).rows[0]?.state,'REVOKED');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.access_grant WHERE id=$1',[tenantGrantId])).rows[0]?.state,'REVOKED');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.administrator WHERE id=$1',[tenantAdminId])).rows[0]?.state,'REVOKED');
});

test('tenant purge preserves a provisioned datasource secret shared by another active tenant', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `purge-shared-source-${suffix}`;
  const otherTenantId = `purge-source-consumer-${suffix}`;
  const subjectId = `purge-shared-operator-${suffix}`;
  const provisionWorkflowId = `provision-shared-${suffix}`;
  const moduleId = `purge-shared-module-${suffix}`;
  const sourceId = `source-${createHash('sha256').update(`${provisionWorkflowId}\0${1}`).digest('hex').slice(0,32)}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  for (const id of [tenantId,otherTenantId]) {
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES($1,'shared source tenant','INACTIVE','READY','DEDICATED',1)`,[id]);
    await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[id]);
  }
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['tenant:archive','tenant:purge'],false,'ACTIVE',1)`,[`purge-shared-admin-${suffix}`,subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
    VALUES('MODULE',$1,NULL,$1,$1,'ACTIVE',1,NULL,NULL),('DATASOURCE',$2,'SOURCE',$2,$2,'ACTIVE',1,'postgres',true)`,[moduleId,sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at)
    VALUES($1,1,'CREATE_NEW','postgres','shared-profile','schema-v1',$2::jsonb,$3,$4,clock_timestamp())`,
  [tenantId,JSON.stringify([{moduleId,alias:'primary',expectedBindingVersion:null}]),subjectId,`shared-plan-${suffix}`]);
  await fixture.pool.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,1)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,initiator_subject_id,authorized_subject_id,handoff_version,plan_version)
    VALUES($1,$2,'PROVISION','COMPLETE','COMPLETE',1,$3,$3,0,1)`,[provisionWorkflowId,tenantId,subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.provisioning_resource(workflow_id,operation_key,tenant_id,plan_version,provider_id,
      target_ref,target_kind,step,attempt,sequence,resource_ref,ownership,status,outcome,receipt_ref,runtime_secret_ref,proof,version)
    VALUES($1,$2,$3,1,'postgres','shared-profile','CREATE_NEW','VERIFY',1,1,'shared-resource','CREATED_BY_JOB',
      'VERIFYING',NULL,'shared-verify-receipt','shared-runtime-secret','{}',1)`,
  [provisionWorkflowId,`shared-verify-${suffix}`,tenantId]);
  await fixture.pool.query("UPDATE foundation.provisioning_resource SET status='VERIFIED',outcome='CONFIRMED',version=2 WHERE workflow_id=$1",
    [provisionWorkflowId]);
  await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
    VALUES('DATASOURCE_SOURCE',$1,'password','shared-vault-ref',1)`,[sourceId]);
  for (const [id,owner] of [[`purge-shared-binding-${suffix}`,tenantId],[`purge-other-binding-${suffix}`,otherTenantId]] as const) {
    await fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
      VALUES($1,$2,$3,'primary',$4,'TENANT_FIRST',false,'ACTIVE',1)`,[id,owner,moduleId,sourceId]);
    await fixture.pool.query(`INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
      VALUES($1,$2,1,$3,'TENANT_DEFAULT',1)`,[`route-${id}`,id,sourceId]);
  }
  const credential = await identity.issueSession(subjectId,60_000);
  const actor = await new TenantContextFactory(identity,{async assertCanSelect(){}}).create(credential,tenantId);
  let dataCleanupCalls = 0;
  const service = new PgTenantLifecycleService(fixture.pool,{retention:{async getRetentionMs(){return 0;}},
    providers:{moduleHooks:provider(),dataCleanup:{
      async lookup(){dataCleanupCalls++;return{status:'NOT_FOUND'};},
      async execute(){dataCleanupCalls++;return{status:'CONFIRMED',receiptReference:'must-not-clean-shared-source'};},
    },secretCleanup:provider(),dataProviderId:'tenant-data',secretProviderId:'tenant-secrets'},
    clock:{now:()=>new Date().toISOString()}});
  const archived = await service.archive(actor,tenantId,1);
  const confirmation = await service.preparePurge(actor,tenantId,archived.version);
  let request = await confirmPurgeWithToken(service, actor, confirmation);
  if(request.status==='PENDING') request = await confirmPurgeWithToken(service, actor, confirmation);
  assert.ok(['STARTED','REPLAYED'].includes(request.status));
  assert.equal((await fixture.pool.query(`SELECT 1 FROM foundation.tenant_purge_secret_snapshot
    WHERE workflow_id=$1 AND owner_kind='PROVISIONING_DATASOURCE_SOURCE'`,[request.workflowId])).rowCount,0);
  const lease = await service.claimPurge(actor,request.workflowId,'purge-shared-worker',60_000);
  assert.ok(lease);
  let purgeStep = '';
  for (let step=0;step<8 && purgeStep!=='DATA_CLEANUP';step++) {
    const current = await fixture.pool.query<{step:string}>(
      'SELECT step FROM foundation.tenant_purge_workflow WHERE workflow_id=$1',[request.workflowId]);
    purgeStep = current.rows[0]?.step ?? '';
    if (purgeStep !== 'DATA_CLEANUP') assert.equal(await service.runOnePurgeStep(actor,lease!), 'STEP_COMPLETED');
  }
  assert.equal(purgeStep,'DATA_CLEANUP');
  await assert.rejects(service.runOnePurgeStep(actor,lease!),{code:'CONFLICT'});
  assert.equal(dataCleanupCalls,0,'the provider must not receive a globally shared database cleanup target');
  await assert.rejects(fixture.pool.query(`UPDATE foundation.secret_binding SET secret_ref='changed-during-purge'
    WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1`,[sourceId]),{code:'23514'});
  assert.equal((await fixture.pool.query("SELECT secret_ref FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1",[sourceId])).rows[0]?.secret_ref,'shared-vault-ref');
});

function provider(): TenantPurgeProviders['moduleHooks'] {
  return {
    async lookup(_actor, _workflow, _stepKey, _operationKey, _providerId, _lease) {
      void [_actor, _workflow, _stepKey, _operationKey, _providerId, _lease];
      return { status:'NOT_FOUND' };
    },
    async execute(_actor, _workflow, stepKey, _operationKey, _providerId, _lease) {
      void [_actor, _workflow, _operationKey, _providerId, _lease];
      return { status:'CONFIRMED', receiptReference:`receipt-${stepKey}` };
    },
  };
}

function dataProvider(): TenantPurgeProviders['dataCleanup'] {
  return {
    async lookup(_actor, _workflow, target, _stepKey, _operationKey, _providerId, _lease) {
      void [_actor, _workflow, _stepKey, _operationKey, _providerId, _lease];
      assert.deepEqual(target,{ mode:'SHARED_TENANT_SCOPE' });
      return { status:'NOT_FOUND' };
    },
    async execute(_actor, _workflow, target, stepKey, _operationKey, _providerId, _lease) {
      void [_actor, _workflow, _operationKey, _providerId, _lease];
      assert.deepEqual(target,{ mode:'SHARED_TENANT_SCOPE' });
      return { status:'CONFIRMED', receiptReference:`receipt-${stepKey}` };
    },
  };
}
