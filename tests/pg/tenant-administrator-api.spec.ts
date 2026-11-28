import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createTenantAdministratorApiHandlers, PgAdministratorService, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('administrator facade rejects malformed pool and options at construction', () => {
  assert.throws(() => new PgAdministratorService(null as never), { code: 'INVALID_INPUT' });
  const pool = { query() {}, connect() {} } as never;
  assert.throws(() => new PgAdministratorService(pool, null as never), { code: 'INVALID_INPUT' });
  assert.throws(() => new PgAdministratorService(pool, { identityRevalidator: 1 } as never), { code: 'INVALID_INPUT' });
  assert.throws(() => new PgAdministratorService(pool, { lockTimeoutMs: 0 }), { code: 'INVALID_INPUT' });
});

test('T09 re-evaluates the same subject admin rights when the selected tenant changes', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantA = `scope-a-${suffix}`;
  const tenantB = `scope-b-${suffix}`;
  const subjectId = `scope-switch-${suffix}`;
  const targetSubjectId = `scope-target-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await identity.registerSubject(targetSubjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'Scope A','ACTIVE','READY','SHARED',1),($2,'Scope B','ACTIVE','READY','SHARED',1)`, [tenantA, tenantB]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($2,$2,0)', [tenantA, tenantB]);
  await fixture.pool.query(`INSERT INTO foundation.membership(tenant_id,subject_id,state,version)
    VALUES($1,$3,'ACTIVE',1),($2,$3,'ACTIVE',1)`, [tenantA, tenantB, subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$3,'SUBTREE',$2,ARRAY['tenant:read'],false,'ACTIVE',1),
          ($4,$3,'SUBTREE',$5,ARRAY['administrator:read'],false,'ACTIVE',1)`,
  [`scope-a-read-${suffix}`, tenantA, subjectId, `scope-b-admin-read-${suffix}`, tenantB]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:read'],false,'ACTIVE',1)`,
  [`scope-b-listed-${suffix}`, targetSubjectId, tenantB]);

  const credential = await identity.issueSession(subjectId, 60_000);
  const contexts = new TenantContextFactory(identity, { async assertCanSelect() {} });
  const actorInA = await contexts.create(credential, tenantA);
  const actorInB = await contexts.create(credential, tenantB);
  const list = createTenantAdministratorApiHandlers(new PgAdministratorService(fixture.pool))
    .get_api_v1_tenants_tenantId_administrators;

  await assert.rejects(list({ operationId: 'get_api_v1_tenants_tenantId_administrators', actor: actorInA,
    requestId: `scope-a-denied-${suffix}`, path: { tenantId: tenantA }, query: { limit: 10 } }), /FORBIDDEN/);
  const allowed = await list({ operationId: 'get_api_v1_tenants_tenantId_administrators', actor: actorInB,
    requestId: `scope-b-allowed-${suffix}`, path: { tenantId: tenantB }, query: { limit: 10 } });
  assert.equal(allowed.status, 200);
  assert.equal((allowed.body as { requestId: string }).requestId, `scope-b-allowed-${suffix}`);
  assert.deepEqual(new Set((allowed.body as { items: readonly { subjectId: string }[] }).items.map(item => item.subjectId)),
    new Set([subjectId, targetSubjectId]));
});

test('tenant administrator POST binds path scope, atomically replays, and audits the original requestId', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `administrator-api-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  const actorSubjectId = `administrator-owner-${suffix}`;
  const targetSubjectId = `administrator-target-${suffix}`;
  await identity.registerSubject(actorSubjectId);
  await identity.registerSubject(targetSubjectId);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'Admin API','ACTIVE','READY','SHARED',1)", [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)", [tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['administrator:grant','tenant:read','tenant:manage'],false,'ACTIVE',1)`, [`administrator-owner-grant-${suffix}`, actorSubjectId]);
  const credential = await identity.issueSession(actorSubjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, tenantId);
  const handler = createTenantAdministratorApiHandlers(new PgAdministratorService(fixture.pool))
    .post_api_v1_tenants_tenantId_administrators;
  const key = `administrator-create-${suffix}`;
  const request = (requestId: string, managementActions = ['tenant:read']) => handler({
    operationId: 'post_api_v1_tenants_tenantId_administrators', actor, requestId,
    path: { tenantId }, headers: { 'Idempotency-Key': key },
    body: { subjectId: targetSubjectId, managementActions },
  });

  const created = await request(`request-first-${suffix}`);
  assert.equal(created.status, 201);
  assert.deepEqual(created.body, { id: (created.body as { id: string }).id, version: 1, state: 'ACTIVE',
    subjectId: targetSubjectId, managementActions: ['tenant:read'] });
  const replay = await request(`request-replay-${suffix}`);
  assert.deepEqual(replay.body, created.body);
  const persistedGrant = await fixture.pool.query("SELECT subject_id,scope_type,scope_tenant_id,actions,state,version FROM foundation.administrator WHERE id=$1",[(created.body as {id:string}).id]);
  assert.deepEqual(persistedGrant.rows,[{subject_id:targetSubjectId,scope_type:'SUBTREE',scope_tenant_id:tenantId,actions:['tenant:read'],state:'ACTIVE',version:1}]);
  const audit = await fixture.pool.query(`SELECT request_id FROM foundation.audit WHERE aggregate_id=$1 AND action='administrator.grant'`,
    [(created.body as { id: string }).id]);
  assert.deepEqual(audit.rows, [{ request_id: `request-first-${suffix}` }]);
  const effects = await fixture.pool.query(`SELECT a.request_id,o.type,o.payload,o.aggregate_version::int FROM foundation.audit a
    JOIN foundation.outbox o ON o.event_id=a.event_id WHERE a.aggregate_id=$1 AND a.action='administrator.grant'`,[(created.body as {id:string}).id]);
  assert.deepEqual(effects.rows,[{request_id:`request-first-${suffix}`,type:'administrator.grant',payload:{aggregateId:(created.body as {id:string}).id},aggregate_version:1}]);
  await assert.rejects(request(`request-conflict-${suffix}`, ['tenant:read', 'tenant:manage']), /IDEMPOTENCY_CONFLICT/);

  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [actorSubjectId]);
  await assert.rejects(request(`request-revoked-${suffix}`), /FORBIDDEN/);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND action='administrator.grant'",[(created.body as {id:string}).id])).rowCount,1);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.outbox WHERE aggregate_id=$1 AND type='administrator.grant'",[(created.body as {id:string}).id])).rowCount,1);
});

test('tenant administrator GET uses a bounded tenant-bound keyset and projects only the contract DTO', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `administrator-page-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  const actorSubjectId = `administrator-reader-${suffix}`;
  await identity.registerSubject(actorSubjectId);
  const targets = [`administrator-page-a-${suffix}`, `administrator-page-b-${suffix}`, `administrator-page-c-${suffix}`];
  for (const subjectId of targets) await identity.registerSubject(subjectId);
  const otherTenantId = `administrator-page-other-${suffix}`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'Admin page','ACTIVE','READY','SHARED',1),($2,'Admin page other','ACTIVE','READY','SHARED',1)", [tenantId, otherTenantId]);
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)", [tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['administrator:read'],false,'ACTIVE',1)`, [`administrator-reader-grant-${suffix}`, actorSubjectId]);
  for (const [index, subjectId] of targets.entries()) {
    await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
      VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:read'],false,'ACTIVE',1)`, [`administrator-page-${index}-${suffix}`, subjectId, tenantId]);
  }
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:read'],false,'ACTIVE',1)`, [`administrator-page-outside-${suffix}`, targets[0], otherTenantId]);
  const credential = await identity.issueSession(actorSubjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, tenantId);
  const index = await fixture.pool.query(`SELECT 1 FROM pg_indexes WHERE schemaname='foundation' AND indexname='administrator_scope_page'`);
  assert.equal(index.rowCount, 1);
  const handler = createTenantAdministratorApiHandlers(new PgAdministratorService(fixture.pool))
    .get_api_v1_tenants_tenantId_administrators;
  const first = await handler({ operationId: 'get_api_v1_tenants_tenantId_administrators', actor, requestId: `admin-page-first-${suffix}`,
    path: { tenantId }, query: { limit: 2 } });
  assert.equal(first.status, 200);
  assert.equal((first.body as { requestId: string }).requestId, `admin-page-first-${suffix}`);
  const firstBody = first.body as { items: readonly { id: string; subjectId: string; managementActions: readonly string[]; [key: string]: unknown }[]; nextCursor: string | null };
  assert.equal(firstBody.items.length, 2);
  assert.ok(firstBody.nextCursor);
  assert.deepEqual(Object.keys(firstBody.items[0]!).sort(), ['id', 'managementActions', 'state', 'subjectId', 'version']);
  const second = await handler({ operationId: 'get_api_v1_tenants_tenantId_administrators', actor, requestId: `admin-page-second-${suffix}`,
    path: { tenantId }, query: { limit: 2, cursor: firstBody.nextCursor! } });
  const all = [...firstBody.items, ...((second.body as { items: typeof firstBody.items }).items)];
  assert.equal(all.length, 3);
  assert.deepEqual(new Set(all.map(item => item.subjectId)), new Set(targets));
  assert.equal((second.body as { nextCursor: string | null }).nextCursor, null);
  await assert.rejects(handler({ operationId: 'get_api_v1_tenants_tenantId_administrators', actor, requestId: `admin-page-invalid-${suffix}`,
    path: { tenantId }, query: { limit: 2, cursor: encodeURIComponent(JSON.stringify({ version: 1, tenantId: `other-${suffix}`, id: all[0]!.id })) } }), /INVALID_INPUT/);
});

test('tenant administrator PATCH and DELETE bind record, tenant path, version, authorization and audit requestId', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `administrator-mutate-${suffix}`;
  const otherTenantId = `administrator-mutate-other-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  const actorSubjectId = `administrator-mutator-${suffix}`;
  const originalSubjectId = `administrator-original-${suffix}`;
  const replacementSubjectId = `administrator-replacement-${suffix}`;
  for (const subjectId of [actorSubjectId, originalSubjectId, replacementSubjectId]) await identity.registerSubject(subjectId);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'Admin mutate','ACTIVE','READY','SHARED',1),($2,'Admin mutate other','ACTIVE','READY','SHARED',1)", [tenantId, otherTenantId]);
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($2,$2,0)", [tenantId, otherTenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['administrator:grant','administrator:revoke','tenant:read','tenant:manage'],false,'ACTIVE',1)`, [`administrator-mutator-grant-${suffix}`, actorSubjectId]);
  const credential = await identity.issueSession(actorSubjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, tenantId);
  const handlers = createTenantAdministratorApiHandlers(new PgAdministratorService(fixture.pool));
  const created = await handlers.post_api_v1_tenants_tenantId_administrators({
    operationId: 'post_api_v1_tenants_tenantId_administrators', actor, requestId: `admin-create-${suffix}`,
    path: { tenantId }, headers: { 'Idempotency-Key': `admin-create-${suffix}` },
    body: { subjectId: originalSubjectId, managementActions: ['tenant:read'] },
  });
  const recordId = (created.body as { id: string }).id;
  const patch = (pathTenantId: string, expectedVersion: number, requestId: string) => handlers.patch_api_v1_tenants_tenantId_administrators_recordId_({
    operationId: 'patch_api_v1_tenants_tenantId_administrators_recordId_', actor, requestId,
    path: { tenantId: pathTenantId, recordId }, body: { subjectId: replacementSubjectId, managementActions: ['tenant:read', 'tenant:manage'], expectedVersion },
  });

  const updated = await patch(tenantId, 1, `admin-update-${suffix}`);
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body, { id: recordId, version: 2, state: 'ACTIVE', subjectId: replacementSubjectId, managementActions: ['tenant:read', 'tenant:manage'] });
  await assert.rejects(patch(tenantId, 1, `admin-update-stale-${suffix}`), /VERSION_CONFLICT/);
  await assert.rejects(patch(otherTenantId, 2, `admin-update-wrong-path-${suffix}`), /NOT_FOUND/);
  const staleState = await fixture.pool.query('SELECT version,subject_id,actions FROM foundation.administrator WHERE id=$1',[recordId]);
  assert.deepEqual(staleState.rows,[{version:2,subject_id:replacementSubjectId,actions:['tenant:read','tenant:manage']}]);
  const updatedAudit = await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE aggregate_id=$1 AND action='administrator.update'", [recordId]);
  assert.deepEqual(updatedAudit.rows, [{ request_id: `admin-update-${suffix}` }]);
  const updatedEvent = await fixture.pool.query(`SELECT type,payload,aggregate_version::int FROM foundation.outbox WHERE aggregate_id=$1 AND type='administrator.update'`,[recordId]);
  assert.deepEqual(updatedEvent.rows,[{type:'administrator.update',payload:{aggregateId:recordId},aggregate_version:2}]);

  const unauthorizedSubjectId = `administrator-unauthorized-${suffix}`;
  await identity.registerSubject(unauthorizedSubjectId);
  const unauthorizedCredential = await identity.issueSession(unauthorizedSubjectId,60_000);
  const unauthorizedActor = await new TenantContextFactory(identity,{async assertCanSelect(){}}).create(unauthorizedCredential,tenantId);
  await assert.rejects(handlers.patch_api_v1_tenants_tenantId_administrators_recordId_({
    operationId:'patch_api_v1_tenants_tenantId_administrators_recordId_',actor:unauthorizedActor,requestId:`admin-update-unauthorized-${suffix}`,
    path:{tenantId,recordId},body:{subjectId:replacementSubjectId,managementActions:['tenant:read'],expectedVersion:2},
  }),/FORBIDDEN/);
  await assert.rejects(handlers.delete_api_v1_tenants_tenantId_administrators_recordId_({
    operationId:'delete_api_v1_tenants_tenantId_administrators_recordId_',actor,requestId:`admin-delete-weak-${suffix}`,
    path:{tenantId,recordId},headers:{'If-Match':'W/"2"'},
  }),/INVALID_INPUT/);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND request_id IN ($2,$3)",[recordId,`admin-update-unauthorized-${suffix}`,`admin-delete-weak-${suffix}`])).rowCount,0);

  const revoked = await handlers.delete_api_v1_tenants_tenantId_administrators_recordId_({
    operationId: 'delete_api_v1_tenants_tenantId_administrators_recordId_', actor, requestId: `admin-delete-${suffix}`,
    path: { tenantId, recordId }, headers: { 'If-Match': '"2"' },
  });
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.body, { id: recordId, version: 3, state: 'REVOKED', subjectId: replacementSubjectId,
    managementActions: ['tenant:read', 'tenant:manage'] });
  const revokedAudit = await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE aggregate_id=$1 AND action='administrator.revoke'", [recordId]);
  assert.deepEqual(revokedAudit.rows, [{ request_id: `admin-delete-${suffix}` }]);
  const revokedEvent = await fixture.pool.query(`SELECT type,payload,aggregate_version::int FROM foundation.outbox WHERE aggregate_id=$1 AND type='administrator.revoke'`,[recordId]);
  assert.deepEqual(revokedEvent.rows,[{type:'administrator.revoke',payload:{aggregateId:recordId},aggregate_version:3}]);
});
