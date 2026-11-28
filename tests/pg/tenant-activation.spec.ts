import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createTenantLifecycleApiHandlers, PgSessionIdentityAdapter, PgTenantLifecycleService, PgTenantRegistryService } from '@ts-foundation/tenant-postgres';
import type { TenantPurgeProviders } from '@ts-foundation/tenant-core';
import { effectiveTenantState, TenantError } from '@ts-foundation/tenant-core';
import { PgBusinessPermitService } from '../../packages/tenant-postgres/src/business-permit.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const clock = { now: () => new Date().toISOString() };

test('tenant lifecycle facade rejects malformed pool, options, and purge providers at construction', () => {
  assert.throws(() => new PgTenantLifecycleService(fixture.pool,undefined as never),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  const providers: TenantPurgeProviders = {
    moduleHooks: effectProvider(),dataCleanup:dataProvider(),secretCleanup:effectProvider(),
    dataProviderId:'tenant-data',secretProviderId:'tenant-secret',
  };
  assert.throws(() => new PgTenantLifecycleService({query() { return Promise.resolve({rows:[]}); }} as never,
    {retention:{async getRetentionMs(){return 0;}},providers,clock}),
  (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => new PgTenantLifecycleService(fixture.pool,
    {retention:{async getRetentionMs(){return 0;}},providers:{...providers,dataCleanup:{} } as never,clock}),
  (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('activation and deactivation update only the target under the tree version and preserve the API request id', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `tenant-state-admin-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['*'],false,'ACTIVE',1)`, [`tenant-state-admin-${suffix}`, subjectId]);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, 'platform');
  const registry = new PgTenantRegistryService(fixture.pool, { clock });
  const root = await registry.createTenant(actor, { name: `state-root-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const child = await registry.createTenant(actor, { name: `state-child-${suffix}`, parentId: root.id, isolationMode: 'SHARED' });
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE',provisioning_state='READY' WHERE id=ANY($1::text[])", [[root.id, child.id]]);

  const providers: TenantPurgeProviders = {
    moduleHooks: effectProvider(), dataCleanup: dataProvider(), secretCleanup: effectProvider(),
    dataProviderId: 'tenant-data', secretProviderId: 'tenant-secrets',
  };
  const lifecycle = new PgTenantLifecycleService(fixture.pool, { retention: { async getRetentionMs() { return 0; } }, providers, clock });
  const handlers = createTenantLifecycleApiHandlers(lifecycle);
  const treeBefore = Number((await fixture.pool.query<{ version: string }>('SELECT version::text AS version FROM foundation.tree_version WHERE singleton')).rows[0]?.version);

  const deactivated = await handlers.post_api_v1_tenants_tenantId_deactivate({
    operationId: 'post_api_v1_tenants_tenantId_deactivate', actor, requestId: 'request-deactivate-root',
    path: { tenantId: root.id }, headers: { 'Idempotency-Key': 'deactivate-root-once' }, body: { expectedVersion: root.version },
  });
  assert.equal(deactivated.status, 200);
  assert.equal((deactivated.body as { localState: string }).localState, 'INACTIVE');
  const replay = await handlers.post_api_v1_tenants_tenantId_deactivate({
    operationId: 'post_api_v1_tenants_tenantId_deactivate', actor, requestId: 'request-deactivate-retry',
    path: { tenantId: root.id }, headers: { 'Idempotency-Key': 'deactivate-root-once' }, body: { expectedVersion: root.version },
  });
  assert.deepEqual(replay.body, deactivated.body);
  await assert.rejects(handlers.post_api_v1_tenants_tenantId_deactivate({
    operationId: 'post_api_v1_tenants_tenantId_deactivate', actor, requestId: 'request-deactivate-mismatch',
    path: { tenantId: root.id }, headers: { 'Idempotency-Key': 'deactivate-root-once' }, body: { expectedVersion: root.version + 1 },
  }), error => error instanceof TenantError && error.code === 'IDEMPOTENCY_CONFLICT');
  const afterDeactivate = await fixture.pool.query<{ id: string; local_state: string; version: number }>(
    'SELECT id,local_state,version::int AS version FROM foundation.tenant WHERE id=ANY($1::text[]) ORDER BY id', [[root.id, child.id]]);
  assert.equal(afterDeactivate.rows.find(row => row.id === root.id)?.local_state, 'INACTIVE');
  assert.equal(afterDeactivate.rows.find(row => row.id === child.id)?.local_state, 'ACTIVE');

  await fixture.pool.query("UPDATE foundation.tenant SET local_state='INACTIVE' WHERE id=$1", [child.id]);
  const activated = await handlers.post_api_v1_tenants_tenantId_activate({
    operationId: 'post_api_v1_tenants_tenantId_activate', actor, requestId: 'request-activate-child',
    path: { tenantId: child.id }, headers: { 'Idempotency-Key': 'activate-child-once' }, body: { expectedVersion: child.version },
  });
  assert.equal(activated.status, 200);
  const states = await fixture.pool.query<{ id: string; localState: 'ACTIVE' | 'INACTIVE'; provisioningState: 'READY' }>(
    'SELECT id,local_state AS "localState",provisioning_state AS "provisioningState" FROM foundation.tenant WHERE id=ANY($1::text[])', [[root.id, child.id]]);
  const parentState = states.rows.find(row => row.id === root.id)!;
  const childState = states.rows.find(row => row.id === child.id)!;
  assert.equal(parentState.localState, 'INACTIVE');
  assert.equal(childState.localState, 'ACTIVE');
  assert.equal(effectiveTenantState([childState, parentState]), false);

  const treeAfter = Number((await fixture.pool.query<{ version: string }>('SELECT version::text AS version FROM foundation.tree_version WHERE singleton')).rows[0]?.version);
  assert.equal(treeAfter, treeBefore + 2);
  const audits = await fixture.pool.query<{ request_id: string }>(`SELECT request_id FROM foundation.audit
    WHERE aggregate_id=ANY($1::text[]) AND request_id=ANY($2::text[]) ORDER BY request_id`, [[`tenant:${root.id}`, `tenant:${child.id}`], ['request-deactivate-root', 'request-activate-child']]);
  assert.deepEqual(new Set(audits.rows.map(row => row.request_id)), new Set(['request-deactivate-root', 'request-activate-child']));
  const outbox = await fixture.pool.query<{ type: string }>('SELECT type FROM foundation.outbox WHERE type=ANY($1::text[]) AND aggregate_id=ANY($2::text[])',
    [['tenant.deactivated', 'tenant.activated'], [`tenant:${root.id}`, `tenant:${child.id}`]]);
  assert.deepEqual(new Set(outbox.rows.map(row => row.type)), new Set(['tenant.deactivated', 'tenant.activated']));
});

test('T40 deactivation allows an existing READ to finish but blocks new permits after commit', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `t40-lifecycle-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['*'],true,'ACTIVE',1)`, [`t40-admin-${suffix}`, subjectId]);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} })
    .create(await identity.issueSession(subjectId, 60_000), 'platform');
  const registry = new PgTenantRegistryService(fixture.pool, { clock });
  const tenant = await registry.createTenant(actor, { name: `t40-lifecycle-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE',provisioning_state='READY' WHERE id=$1", [tenant.id]);
  await fixture.pool.query(`INSERT INTO foundation.membership(tenant_id,subject_id,state,version)
    VALUES($1,$2,'ACTIVE',1)`, [tenant.id, subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
    valid_from,expires_at,state,version,issued_by)
    VALUES($1,$2,$3,'reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',
      clock_timestamp()+interval '1 hour','ACTIVE',1,$2)`, [`t40-read-${suffix}`, subjectId, tenant.id]);

  const permits = new PgBusinessPermitService(fixture.pool);
  let announceRead!: () => void;
  let releaseRead!: () => void;
  const readStarted = new Promise<void>(resolve => { announceRead = resolve; });
  const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
  const heldRead = permits.runAuthorizedOperation(actor,
    { targetTenantId: tenant.id, resource: 'reports', action: 'read' }, 'READ', async () => {
      announceRead();
      await readGate;
      return 'read-completed';
    });
  await readStarted;

  const lifecycle = new PgTenantLifecycleService(fixture.pool, {
    retention: { async getRetentionMs() { return 0; } },
    providers: { moduleHooks: effectProvider(), dataCleanup: dataProvider(), secretCleanup: effectProvider(),
      dataProviderId: 't40-data', secretProviderId: 't40-secrets' },
    clock, lockTimeoutMs: 100,
  });
  let readCompleted = false;
  void heldRead.then(() => { readCompleted = true; });
  const deactivated = await lifecycle.deactivate(actor, tenant.id, tenant.version);
  assert.equal(deactivated.localState, 'INACTIVE');
  assert.equal(deactivated.version, tenant.version + 1);
  assert.equal(readCompleted, false, 'a READ already authorized before the state change may finish');
  let callbackCalled = false;
  await assert.rejects(permits.runAuthorizedOperation(actor,
    { targetTenantId: tenant.id, resource: 'reports', action: 'read' }, 'READ', async () => {
      callbackCalled = true;
      return 'must-not-run';
    }), { code: 'FORBIDDEN' });
  assert.equal(callbackCalled, false);
  releaseRead();
  assert.equal(await heldRead, 'read-completed');
});

test('T40 ancestor lifecycle changes respect descendant freezes and UNKNOWN effects', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `t40-ancestor-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['*'],true,'ACTIVE',1)`, [`t40-ancestor-admin-${suffix}`, subjectId]);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} })
    .create(await identity.issueSession(subjectId, 60_000), 'platform');
  const registry = new PgTenantRegistryService(fixture.pool, { clock });
  const root = await registry.createTenant(actor, { name: `t40-ancestor-root-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const child = await registry.createTenant(actor, { name: `t40-ancestor-child-${suffix}`, parentId: root.id, isolationMode: 'SHARED' });
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE',provisioning_state='READY' WHERE id=ANY($1::text[])", [[root.id, child.id]]);
  const lifecycle = new PgTenantLifecycleService(fixture.pool, {
    retention: { async getRetentionMs() { return 0; } },
    providers: { moduleHooks: effectProvider(), dataCleanup: dataProvider(), secretCleanup: effectProvider(),
      dataProviderId: 't40-data', secretProviderId: 't40-secrets' },
    clock,
  });

  await fixture.pool.query("INSERT INTO foundation.security_freeze(tenant_id,mode) VALUES($1,'ALL_FROZEN')", [root.id]);
  await assert.rejects(lifecycle.deactivate(actor, child.id, child.version), { code: 'TENANT_FROZEN' });
  await fixture.pool.query('DELETE FROM foundation.security_freeze WHERE tenant_id=$1', [root.id]);

  const effectId = randomUUID();
  await fixture.pool.query(`INSERT INTO foundation.security_effect(id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,
    identity_version,tree_version,route_version,ancestor_ids,grant_ids,backend_pid,state)
    VALUES($1,$2,$3,$4,'reports','effect','EFFECT',1,1,NULL,$5,ARRAY[]::text[],0,'UNKNOWN')`,
    [effectId, subjectId, actor.sessionRef, child.id, [root.id, child.id]]);
  await assert.rejects(lifecycle.deactivate(actor, root.id, root.version), { code: 'CONFLICT' });
  assert.deepEqual((await fixture.pool.query('SELECT local_state,version FROM foundation.tenant WHERE id=$1', [root.id])).rows,
    [{ local_state: 'ACTIVE', version: root.version }]);

  await fixture.pool.query("UPDATE foundation.security_effect SET state='SUCCEEDED' WHERE id=$1", [effectId]);
  const deactivated = await lifecycle.deactivate(actor, root.id, root.version);
  assert.equal(deactivated.localState, 'INACTIVE');
  assert.equal(deactivated.version, root.version + 1);
});

test('T05 ancestor deactivation blocks A1 and A11 then reactivation restores only the locally active descendant', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `t05-subject-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['*'],false,'ACTIVE',1)`,[`t05-platform-admin-${suffix}`,subjectId]);
  const actor = await new TenantContextFactory(identity,{async assertCanSelect(){}})
    .create(await identity.issueSession(subjectId,60_000),'platform');
  const registry = new PgTenantRegistryService(fixture.pool,{clock});
  const a = await registry.createTenant(actor,{name:`T05-A-${suffix}`,parentId:null,isolationMode:'SHARED'});
  const a1 = await registry.createTenant(actor,{name:`T05-A1-${suffix}`,parentId:a.id,isolationMode:'SHARED'});
  const a11 = await registry.createTenant(actor,{name:`T05-A11-${suffix}`,parentId:a1.id,isolationMode:'SHARED'});
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE',provisioning_state='READY' WHERE id=ANY($1::text[])",[[a.id,a1.id,a11.id]]);
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='INACTIVE' WHERE id=$1",[a11.id]);
  for (const tenantId of [a1.id,a11.id]) {
    await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)",[tenantId,subjectId]);
    await fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
      valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['read'],false,clock_timestamp(),clock_timestamp()+interval '1 hour','ACTIVE',1,$2)`,
      [`t05-grant-${tenantId}-${suffix}`,subjectId,tenantId]);
  }
  const permits = new PgBusinessPermitService(fixture.pool);
  const runRead = (tenantId:string) => permits.runAuthorizedOperation(actor,
    {targetTenantId:tenantId,resource:'reports',action:'read'},'READ',async()=>tenantId);
  assert.equal(await runRead(a1.id),a1.id);
  await assert.rejects(runRead(a11.id),/FORBIDDEN/,'A11 starts locally inactive');

  const lifecycle = new PgTenantLifecycleService(fixture.pool,{retention:{async getRetentionMs(){return 0;}},providers:{
    moduleHooks:effectProvider(),dataCleanup:dataProvider(),secretCleanup:effectProvider(),dataProviderId:'tenant-data',secretProviderId:'tenant-secrets',
  },clock});
  const handlers = createTenantLifecycleApiHandlers(lifecycle);
  const deactivated = await handlers.post_api_v1_tenants_tenantId_deactivate({operationId:'post_api_v1_tenants_tenantId_deactivate',
    actor,requestId:`t05-deactivate-${suffix}`,path:{tenantId:a.id},headers:{'Idempotency-Key':`t05-deactivate-key-${suffix}`},body:{expectedVersion:a.version}});
  const deactivatedVersion = (deactivated.body as {version:number}).version;
  assert.equal((deactivated.body as {localState:string}).localState,'INACTIVE');
  for (const tenantId of [a1.id,a11.id]) {
    let callbackCalled=false;
    await assert.rejects(permits.runAuthorizedOperation(actor,{targetTenantId:tenantId,resource:'reports',action:'read'},'READ',async()=>{
      callbackCalled=true;return 'must-not-run';
    }),/FORBIDDEN/);
    assert.equal(callbackCalled,false);
  }

  const activated = await handlers.post_api_v1_tenants_tenantId_activate({operationId:'post_api_v1_tenants_tenantId_activate',
    actor,requestId:`t05-activate-${suffix}`,path:{tenantId:a.id},headers:{'Idempotency-Key':`t05-activate-key-${suffix}`},body:{expectedVersion:deactivatedVersion}});
  assert.equal((activated.body as {localState:string}).localState,'ACTIVE');
  assert.equal(await runRead(a1.id),a1.id);
  await assert.rejects(runRead(a11.id),/FORBIDDEN/,'restoring A must not activate the locally inactive A11');
  const states = await fixture.pool.query<{id:string;local_state:string}>(
    'SELECT id,local_state FROM foundation.tenant WHERE id=ANY($1::text[]) ORDER BY id',[[a.id,a1.id,a11.id]]);
  assert.deepEqual(states.rows.map(row=>[row.id,row.local_state]),[[a.id,'ACTIVE'],[a1.id,'ACTIVE'],[a11.id,'INACTIVE']].sort((x,y)=>x[0]!.localeCompare(y[0]!)));
});

test('archive, purge-preview and purge-job API handlers persist idempotent outcomes through their fixed lifecycle facade', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `tenant-lifecycle-api-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['*'],false,'ACTIVE',1)`, [`tenant-lifecycle-admin-${suffix}`, subjectId]);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, 'platform');
  const registry = new PgTenantRegistryService(fixture.pool, { clock });
  const tenant = await registry.createTenant(actor, { name: `lifecycle-api-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='INACTIVE',provisioning_state='READY' WHERE id=$1", [tenant.id]);
  const providers: TenantPurgeProviders = {
    moduleHooks: effectProvider(), dataCleanup: dataProvider(), secretCleanup: effectProvider(),
    dataProviderId: 'tenant-data', secretProviderId: 'tenant-secrets',
  };
  const lifecycle = new PgTenantLifecycleService(fixture.pool, { retention: { async getRetentionMs() { return 0; } }, providers, clock });
  const handlers = createTenantLifecycleApiHandlers(lifecycle);
  const treeBefore = Number((await fixture.pool.query<{ version: string }>('SELECT version::text AS version FROM foundation.tree_version WHERE singleton')).rows[0]?.version);
  const archived = await handlers.post_api_v1_tenants_tenantId_archive({
    operationId: 'post_api_v1_tenants_tenantId_archive', actor, requestId: `archive-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `archive-once-${suffix}` }, body: { expectedVersion: tenant.version },
  });
  const archiveReplay = await handlers.post_api_v1_tenants_tenantId_archive({
    operationId: 'post_api_v1_tenants_tenantId_archive', actor, requestId: `archive-retry-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `archive-once-${suffix}` }, body: { expectedVersion: tenant.version },
  });
  assert.deepEqual(archiveReplay.body, archived.body);
  let archivedTenant = archived.body as { version: number; localState: string };
  assert.equal(archivedTenant.localState, 'ARCHIVED');
  const treeAfterArchive = Number((await fixture.pool.query<{ version: string }>('SELECT version::text AS version FROM foundation.tree_version WHERE singleton')).rows[0]?.version);
  assert.equal(treeAfterArchive, treeBefore + 1);
  const archiveAudit = await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM foundation.audit
    WHERE aggregate_id=$1 AND request_id=ANY($2::text[])`, [`tenant:${tenant.id}`, [`archive-${suffix}`, `archive-retry-${suffix}`]]);
  assert.equal(archiveAudit.rows[0]?.count, 1);
  const archiveOutbox = await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM foundation.outbox
    WHERE aggregate_id=$1 AND type='tenant.archived'`, [`tenant:${tenant.id}`]);
  assert.equal(archiveOutbox.rows[0]?.count, 1);

  const moduleId = `lifecycle-module-${suffix}`;
  const sourceId = `lifecycle-source-${suffix}`;
  const bindingId = `lifecycle-binding-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code)
    VALUES('MODULE',$1,$1,$1,'ACTIVE',1,$1)`, [moduleId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
    VALUES('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true)`, [sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
    VALUES($1,$2,$3,'primary',$4,'TENANT_FIRST',true,'ACTIVE',1)`, [bindingId, tenant.id, moduleId, sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
    VALUES($1,$2,1,$3,'EXACT',1)`, [`lifecycle-route-${suffix}`, bindingId, sourceId]);

  const restored = await handlers.post_api_v1_tenants_tenantId_restore({
    operationId: 'post_api_v1_tenants_tenantId_restore', actor, requestId: `restore-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `restore-once-${suffix}` },
    body: { expectedVersion: archivedTenant.version },
  });
  const restoredTenant = restored.body as { version: number; localState: string };
  assert.equal(restored.status, 200);
  assert.equal(restoredTenant.localState, 'INACTIVE');
  assert.equal(restoredTenant.version, archivedTenant.version + 1);
  const rearchived = await handlers.post_api_v1_tenants_tenantId_archive({
    operationId: 'post_api_v1_tenants_tenantId_archive', actor, requestId: `rearchive-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `rearchive-once-${suffix}` },
    body: { expectedVersion: restoredTenant.version },
  });
  archivedTenant = rearchived.body as typeof archivedTenant;
  assert.equal(archivedTenant.localState, 'ARCHIVED');
  assert.equal(archivedTenant.version, restoredTenant.version + 1);

  const preview = await handlers.post_api_v1_tenants_tenantId_purge_previews({
    operationId: 'post_api_v1_tenants_tenantId_purge_previews', actor, requestId: `preview-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `preview-once-${suffix}` }, body: { expectedVersion: archivedTenant.version },
  });
  const previewBody = preview.body as { confirmationId: string; tenantId: string; version: number; eligibleAt: string; expiresAt: string; requestId: string };
  assert.equal(preview.status, 200);
  assert.equal(previewBody.tenantId, tenant.id);
  assert.equal(previewBody.version, archivedTenant.version);
  assert.equal(previewBody.requestId, `preview-${suffix}`);
  const previewReplay = await handlers.post_api_v1_tenants_tenantId_purge_previews({
    operationId: 'post_api_v1_tenants_tenantId_purge_previews', actor, requestId: `preview-retry-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `preview-once-${suffix}` }, body: { expectedVersion: archivedTenant.version },
  });
  assert.equal((previewReplay.body as typeof previewBody).confirmationId, previewBody.confirmationId);
  const confirmations = await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM foundation.tenant_purge_confirmation WHERE tenant_id=$1', [tenant.id]);
  assert.equal(confirmations.rows[0]?.count, 1);
  await assert.rejects(handlers.post_api_v1_tenants_tenantId_purge_jobs({
    operationId: 'post_api_v1_tenants_tenantId_purge_jobs', actor, requestId: `purge-invalid-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `purge-once-${suffix}` },
    body: { expectedVersion: archivedTenant.version, confirmationId: previewBody.confirmationId, confirmTenantId: 'other-tenant' },
  }), error => error instanceof TenantError && error.code === 'INVALID_INPUT');
  const purgeRequest = await handlers.post_api_v1_tenants_tenantId_purge_jobs({
    operationId: 'post_api_v1_tenants_tenantId_purge_jobs', actor, requestId: `purge-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `purge-once-${suffix}` },
    body: { expectedVersion: archivedTenant.version, confirmationId: previewBody.confirmationId, confirmTenantId: tenant.id },
  });
  await assert.rejects(handlers.post_api_v1_tenants_tenantId_purge_jobs({
    operationId: 'post_api_v1_tenants_tenantId_purge_jobs', actor, requestId: `purge-mismatch-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `purge-once-${suffix}` },
    body: { expectedVersion: archivedTenant.version + 1, confirmationId: previewBody.confirmationId, confirmTenantId: tenant.id },
  }), error => error instanceof TenantError && error.code === 'IDEMPOTENCY_CONFLICT');
  const purgeReplay = await handlers.post_api_v1_tenants_tenantId_purge_jobs({
    operationId: 'post_api_v1_tenants_tenantId_purge_jobs', actor, requestId: `purge-retry-${suffix}`,
    path: { tenantId: tenant.id }, headers: { 'Idempotency-Key': `purge-once-${suffix}` },
    body: { expectedVersion: archivedTenant.version, confirmationId: previewBody.confirmationId, confirmTenantId: tenant.id },
  });
  assert.equal(purgeRequest.status, 202);
  const purgeBody = purgeRequest.body as { id: string; state: string; version: number; requestId: string };
  assert.deepEqual(purgeBody, { id: purgeBody.id, state: 'PENDING', version: 1, requestId: `purge-${suffix}` });
  assert.equal(purgeReplay.status, purgeRequest.status);
  const replayBody = purgeReplay.body as typeof purgeBody;
  assert.equal(replayBody.id, purgeBody.id, 'idempotent replay must retain the original workflow');
  assert.equal(replayBody.requestId, purgeBody.requestId, 'idempotent replay must retain the original request id');
  assert.equal(replayBody.state, 'RUNNING', 'replay projects the workflow state after its next authorized worker step');
  assert.ok(replayBody.version > purgeBody.version, 'replay exposes the current durable workflow version');
  const purgeWorkflows = await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM foundation.tenant_purge_workflow WHERE tenant_id=$1', [tenant.id]);
  assert.equal(purgeWorkflows.rows[0]?.count, 1);
});

function effectProvider(): TenantPurgeProviders['moduleHooks'] {
  return {
    async lookup() { return { status: 'NOT_FOUND' }; },
    async execute(_actor, _workflow, stepKey) { return { status: 'CONFIRMED', receiptReference: `receipt-${stepKey}` }; },
  };
}

function dataProvider(): TenantPurgeProviders['dataCleanup'] {
  return {
    async lookup() { return { status: 'NOT_FOUND' }; },
    async execute() { return { status: 'CONFIRMED', receiptReference: 'receipt-data-cleanup' }; },
  };
}
