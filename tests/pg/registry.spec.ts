import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import { PgRegistryService } from '../../packages/tenant-postgres/src/registry-service.js';
import { PgRegistryRepository } from '../../packages/tenant-postgres/src/registry-repository.js';
import { createPlatformRegistryApiHandlers } from '../../packages/tenant-postgres/src/tenant-api-handlers.js';
import { createPgFixture } from './fixture.js';
import type { TransactionQuery } from '../../packages/tenant-postgres/src/tenant-repository.js';

const actor: TenantContext = { subjectId: 'registry-admin', sessionRef: '00000000-0000-4000-8000-000000000001', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'untrusted' };
const clock = { now: () => '2026-01-01T00:00:00.000Z' };
async function seedAdmin(pool: Pool, actions = ['module:manage', 'resource:manage', 'datasource:manage']) {
  await pool.query("INSERT INTO foundation.identity_subject(id) VALUES('registry-admin')");
  await pool.query("INSERT INTO foundation.identity_session(id,subject_id,token_hash,expires_at,session_version) VALUES($1,'registry-admin',$2,clock_timestamp()+interval '1 hour',1)", [actor.sessionRef,'a'.repeat(64)]);
  await pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('registry-owner','registry-admin','PLATFORM',NULL,$1,true,'ACTIVE',1)", [actions]);
}
const makeService = (pool: Pool) => new PgRegistryService(pool, { clock, identityRevalidator: async () => undefined });

test('datasource source page rejects blank direct adapter cursors before querying', async () => {
  let called = false;
  const query: TransactionQuery = async <R extends QueryResultRow>() => {
    called = true;
    return { rows: [], rowCount: 0 } as unknown as QueryResult<R>;
  };
  const repository = new PgRegistryRepository(query);
  await assert.rejects(repository.listDatasourceSourcePage(10, ''), { code: 'INVALID_INPUT' });
  await assert.rejects(repository.listDatasourceSourcePage(10, '   '), { code: 'INVALID_INPUT' });
  assert.equal(called, false);
});

test('registry repository rejects stale or arbitrary node versions before advancing the tree', async () => {
  let calls = 0;
  const query: TransactionQuery = async <R extends QueryResultRow>() => {
    calls++;
    return { rows: [{ version: 2 }], rowCount: 1 } as unknown as QueryResult<R>;
  };
  const repository = new PgRegistryRepository(query);
  await assert.rejects(repository.updateVersioned({ version: 4 } as never, 2, 1), { code: 'VERSION_CONFLICT' });
  assert.equal(calls, 0);
});

test('registry SQL enforces depth on insert and on moving a subtree', async () => {
  const fixture = await createPgFixture();
  try {
    const add = (id: string, parent: string | null) => fixture.pool.query(
      "INSERT INTO foundation.registry_node(category,id,parent_id,name,order_key,state,version) VALUES('MODULE',$1,$2,'module','a','ACTIVE',1)",
      [id, parent],
    );
    for (let depth = 0; depth <= 64; depth++) {
      await add(`level-${depth}`, depth === 0 ? null : `level-${depth - 1}`);
    }
    const depthError = { code: '23514', constraint: 'registry_tree_depth' };
    await assert.rejects(add('level-65', 'level-64'), depthError);
    await add('moving', null);
    await add('moving-child', 'moving');
    const move = (parent: string) => fixture.pool.query(
      "UPDATE foundation.registry_node SET parent_id=$1 WHERE category='MODULE' AND id='moving'", [parent],
    );
    assert.equal((await move('level-62')).rowCount, 1);
    await assert.rejects(move('level-63'), depthError);
  } finally { await fixture.close(); }
});

test('registry repository returns a full category at capacity and rejects overflow', async () => {
  const fixture = await createPgFixture();
  try {
    const repository = new PgRegistryRepository((sql, params) => fixture.pool.query(sql, params));
    await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,name,order_key,state,version)
      SELECT 'MODULE','capacity-' || n,'module','a','ACTIVE',1 FROM generate_series(1,9999) AS n`);
    const concurrent = await Promise.allSettled(['capacity-race-a','capacity-race-b'].map(id => fixture.pool.query(`
      INSERT INTO foundation.registry_node(category,id,name,order_key,state,version) VALUES('MODULE',$1,'module','b','ACTIVE',1)`,[id])));
    assert.equal(concurrent.filter(result => result.status === 'fulfilled').length,1);
    assert.equal(concurrent.filter(result => result.status === 'rejected' && (result.reason as { constraint?:string }).constraint === 'registry_category_capacity').length,1);
    assert.equal((await repository.list('MODULE')).length, 10_000);
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,name,order_key,state,version)
      VALUES('MODULE','capacity-overflow','overflow','b','ACTIVE',1)`), { code: '23514', constraint: 'registry_category_capacity' });
    await fixture.pool.query('ALTER TABLE foundation.registry_node DISABLE TRIGGER registry_node_z_limits');
    await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,name,order_key,state,version)
      VALUES('MODULE','capacity-overflow','overflow','b','ACTIVE',1)`);
    await assert.rejects(repository.list('MODULE'), /TREE_LIMIT_EXCEEDED/);
  } finally { await fixture.close(); }
});

test('platform module API returns an authorized bounded id-keyset page and contract DTO', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code,service_name)
      VALUES ('MODULE','page-c','C','a','ACTIVE',1,'code-c','svc-c'),
             ('MODULE','page-a','A','z','ACTIVE',1,'code-a','svc-a'),
             ('MODULE','page-b','B','m','INACTIVE',2,'code-b','svc-b')`);
    const handlers = createPlatformRegistryApiHandlers(makeService(fixture.pool));
    const first = await handlers.get_api_v1_platform_modules({ operationId: 'get_api_v1_platform_modules', actor,
      requestId: 'module-page-request-1', path: {}, headers: {}, query: { limit: 2 } });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, {
      items: [
        { id: 'page-a', version: 1, state: 'ACTIVE', parentId: null, name: 'A', orderKey: 'z', code: 'code-a', serviceName: 'svc-a' },
        { id: 'page-b', version: 2, state: 'INACTIVE', parentId: null, name: 'B', orderKey: 'm', code: 'code-b', serviceName: 'svc-b' },
      ], nextCursor: 'page-b', requestId: 'module-page-request-1',
    });
    const second = await handlers.get_api_v1_platform_modules({ operationId: 'get_api_v1_platform_modules', actor,
      requestId: 'module-page-request-2', path: {}, headers: {}, query: { limit: 2, cursor: 'page-b' } });
    assert.deepEqual(second.body, {
      items: [{ id: 'page-c', version: 1, state: 'ACTIVE', parentId: null, name: 'C', orderKey: 'a', code: 'code-c', serviceName: 'svc-c' }],
      nextCursor: null, requestId: 'module-page-request-2',
    });
  } finally { await fixture.close(); }
});

test('platform datasource API pages source records only and exposes the secret-presence flag without credentials', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const service = makeService(fixture.pool);
    const group = await service.createDatasourceGroup(actor,{parentId:null,name:'Production',description:null,orderKey:'a',expectedTreeVersion:1});
    const sourceC = await service.createDatasourceSource(actor,{parentId:group.node.id,name:'Source C',adapterType:'POSTGRES',description:null,orderKey:'c',expectedTreeVersion:2});
    const sourceA = await service.createDatasourceSource(actor,{parentId:group.node.id,name:'Source A',adapterType:'POSTGRES',poolPolicy:{maxPoolSize:8},description:null,orderKey:'a',expectedTreeVersion:3});
    const idOrder = [sourceC.node.id,sourceA.node.id].sort();
    await fixture.pool.query("UPDATE foundation.registry_node SET order_key=CASE WHEN id=$1 THEN 'z' ELSE 'a' END WHERE category='DATASOURCE' AND id=ANY($2::text[])",
      [idOrder[0],[sourceC.node.id,sourceA.node.id]]);
    const handlers = createPlatformRegistryApiHandlers(service);
    const first = await handlers.get_api_v1_platform_datasources({operationId:'get_api_v1_platform_datasources',actor,
      requestId:'datasource-page-1',path:{},query:{limit:1},headers:{}});
    const firstBody = first.body as {items:readonly Record<string,unknown>[]; nextCursor:string; requestId:string};
    assert.equal(firstBody.items.length,1);
    const firstItem = firstBody.items[0]!;
    const firstSource = [sourceC.node,sourceA.node].find(source => source.id === firstItem.id)!;
    assert.equal(firstSource.id,idOrder[0],'the flat page uses ID order even when orderKey order is the reverse');
    assert.deepEqual(firstItem,{id:firstSource.id,version:1,state:'ACTIVE',parentId:group.node.id,name:firstSource.name,
      orderKey:'z',adapterType:'POSTGRES',...(firstSource.id === sourceA.node.id ? {poolPolicy:{maxPoolSize:8}} : {}),secretConfigured:false});
    assert.equal(firstBody.nextCursor,firstSource.id);
    assert.equal(firstBody.requestId,'datasource-page-1');
    const cursor = (first.body as {nextCursor:string}).nextCursor;
    const second = await handlers.get_api_v1_platform_datasources({operationId:'get_api_v1_platform_datasources',actor,
      requestId:'datasource-page-2',path:{},query:{limit:1,cursor},headers:{}});
    const item = (second.body as {items:readonly Record<string,unknown>[]}).items[0]!;
    assert.equal(item.id,idOrder[1]);
    assert.notEqual(item.id,firstSource.id);
    assert.ok([sourceC.node.id,sourceA.node.id].includes(item.id as string));
    assert.equal(item.adapterType,'POSTGRES');
    assert.equal('secretRef' in item,false);
    assert.equal('password' in item,false);
    assert.equal((second.body as {nextCursor:null}).nextCursor,null);
  } finally { await fixture.close(); }
});

test('platform datasource API creates the source and binds its opaque secret reference atomically', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const service = makeService(fixture.pool);
    const group = await service.createDatasourceGroup(actor,{parentId:null,name:'Production',description:null,orderKey:'a',expectedTreeVersion:1});
    const handlers = createPlatformRegistryApiHandlers(service);
    const request = { operationId:'post_api_v1_platform_datasources' as const,actor,requestId:'datasource-create-request',path:{},query:{},
      headers:{'Idempotency-Key':'datasource-create-key'},body:{parentId:group.node.id,name:'Analytics DB',adapterType:'POSTGRES' as const,
        poolPolicy:{maxPoolSize:8},secretRef:'opaque-secret-ref',expectedVersion:2} };
    const created = await handlers.post_api_v1_platform_datasources(request);
    assert.equal(created.status,201);
    const dto = created.body as Record<string,unknown>;
    assert.deepEqual({version:dto.version,state:dto.state,parentId:dto.parentId,name:dto.name,adapterType:dto.adapterType,
      poolPolicy:dto.poolPolicy,secretConfigured:dto.secretConfigured},
    {version:2,state:'ACTIVE',parentId:group.node.id,name:'Analytics DB',adapterType:'POSTGRES',poolPolicy:{maxPoolSize:8},secretConfigured:true});
    assert.equal('secretRef' in dto,false);
    const binding = await fixture.pool.query<{secret_ref:string;owner_version:number}>(
      "SELECT secret_ref,owner_version::int AS owner_version FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1 AND owner_slot='runtime'",
      [dto.id]);
    assert.deepEqual(binding.rows,[{secret_ref:'opaque-secret-ref',owner_version:2}]);
    const replay = await handlers.post_api_v1_platform_datasources({...request,requestId:'datasource-create-replay'});
    assert.deepEqual(replay.body,created.body);
    await assert.rejects(handlers.post_api_v1_platform_datasources({...request,body:{...request.body,secretRef:'other-secret-ref'}}),/IDEMPOTENCY_CONFLICT/);
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS count FROM foundation.audit WHERE action='registry.datasource.created' AND request_id='datasource-create-request'")).rows[0]?.count,1);
  } finally { await fixture.close(); }
});

test('platform datasource API deletes by strong ETag and returns only the safe datasource DTO', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const service = makeService(fixture.pool);
    const group = await service.createDatasourceGroup(actor,{parentId:null,name:'Production',description:null,orderKey:'a',expectedTreeVersion:1});
    const source = await service.createDatasourceSource(actor,{parentId:group.node.id,name:'Sales DB',adapterType:'POSTGRES',
      poolPolicy:{maxPoolSize:8},description:null,orderKey:'a',expectedTreeVersion:2});
    const handlers = createPlatformRegistryApiHandlers(service);
    const result = await handlers.delete_api_v1_platform_datasources_recordId_({operationId:'delete_api_v1_platform_datasources_recordId_',
      actor,requestId:'datasource-delete-request',path:{recordId:source.node.id},query:{},headers:{'If-Match':'"1"'}});
    assert.deepEqual(result.body,{id:source.node.id,version:2,state:'DELETED',parentId:group.node.id,name:'Sales DB',orderKey:'a',
      adapterType:'POSTGRES',poolPolicy:{maxPoolSize:8},secretConfigured:false});
    assert.equal('secretRef' in (result.body as object),false);
    assert.equal('password' in (result.body as object),false);
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='registry.datasource.deleted'")).rows[0]?.request_id,
      'datasource-delete-request');
  } finally { await fixture.close(); }
});

test('platform datasource PATCH updates metadata and opaque secret binding in one owner version', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const service = makeService(fixture.pool);
    const group = await service.createDatasourceGroup(actor,{parentId:null,name:'Production',description:null,orderKey:'a',expectedTreeVersion:1});
    const handlers = createPlatformRegistryApiHandlers(service);
    const created = await handlers.post_api_v1_platform_datasources({operationId:'post_api_v1_platform_datasources',actor,
      requestId:'datasource-patch-create',path:{},query:{},headers:{'Idempotency-Key':'datasource-patch-create-key'},
      body:{parentId:group.node.id,name:'Analytics DB',adapterType:'POSTGRES',secretRef:'opaque-secret-ref-v1',expectedVersion:2}});
    const sourceId = (created.body as {id:string}).id;
    const patched = await handlers.patch_api_v1_platform_datasources_recordId_({operationId:'patch_api_v1_platform_datasources_recordId_',actor,
      requestId:'datasource-patch-request',path:{recordId:sourceId},query:{},headers:{},
      body:{expectedVersion:2,name:'Analytics Primary',poolPolicy:{maxPoolSize:12},secretRef:'opaque-secret-ref-v2'}});
    assert.deepEqual(patched.body,{id:sourceId,version:3,state:'ACTIVE',parentId:group.node.id,name:'Analytics Primary',
      orderKey:'Analytics DB',adapterType:'POSTGRES',poolPolicy:{maxPoolSize:12},secretConfigured:true});
    assert.equal('secretRef' in (patched.body as object),false);
    const binding = await fixture.pool.query<{secret_ref:string;owner_version:number}>(
      "SELECT secret_ref,owner_version::int AS owner_version FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1 AND owner_slot='runtime'",
      [sourceId]);
    assert.deepEqual(binding.rows,[{secret_ref:'opaque-secret-ref-v2',owner_version:3}]);
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='registry.datasource.updated'")).rows[0]?.request_id,
      'datasource-patch-request');

    const secretOnly = await handlers.patch_api_v1_platform_datasources_recordId_({operationId:'patch_api_v1_platform_datasources_recordId_',actor,
      requestId:'datasource-secret-only-request',path:{recordId:sourceId},query:{},headers:{},
      body:{expectedVersion:3,secretRef:'opaque-secret-ref-v3'}});
    assert.deepEqual(secretOnly.body,{...patched.body,version:4});
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='registry.datasource.updated' AND request_id='datasource-secret-only-request'")).rows[0]?.request_id,
      'datasource-secret-only-request');
    assert.equal((await fixture.pool.query("SELECT secret_ref FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1 AND owner_slot='runtime'",
      [sourceId])).rows[0]?.secret_ref,'opaque-secret-ref-v3');
  } finally { await fixture.close(); }
});

test('platform module API creates idempotently, updates by node version, and deletes with a strong ETag', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const handlers = createPlatformRegistryApiHandlers(makeService(fixture.pool));
    const created = await handlers.post_api_v1_platform_modules({ operationId:'post_api_v1_platform_modules',actor,
      requestId:'module-create-request',path:{},query:{},headers:{'Idempotency-Key':'module-create-key'},
      body:{ code:'billing',name:'Billing',parentId:null,expectedVersion:1 } });
    assert.equal(created.status,201);
    const dto = created.body as { id:string; version:number; state:string; name:string; code:string };
    assert.deepEqual({ version:dto.version,state:dto.state,name:dto.name,code:dto.code },
      { version:1,state:'ACTIVE',name:'Billing',code:'billing' });
    const replay = await handlers.post_api_v1_platform_modules({ operationId:'post_api_v1_platform_modules',actor,
      requestId:'module-create-replay',path:{},query:{},headers:{'Idempotency-Key':'module-create-key'},
      body:{ code:'billing',name:'Billing',parentId:null,expectedVersion:1 } });
    assert.deepEqual(replay,created);
    await handlers.post_api_v1_platform_modules({ operationId:'post_api_v1_platform_modules',actor,
      requestId:'module-create-other',path:{},query:{},headers:{'Idempotency-Key':'module-create-other-key'},
      body:{ code:'reports',name:'Reports',parentId:null,expectedVersion:2 } });
    const replayAfterTreeChange = await handlers.post_api_v1_platform_modules({ operationId:'post_api_v1_platform_modules',actor,
      requestId:'module-create-replay-after-tree-change',path:{},query:{},headers:{'Idempotency-Key':'module-create-key'},
      body:{ code:'billing',name:'Billing',parentId:null,expectedVersion:1 } });
    assert.deepEqual(replayAfterTreeChange,created);
    await assert.rejects(handlers.post_api_v1_platform_modules({ operationId:'post_api_v1_platform_modules',actor,
      requestId:'module-create-conflict',path:{},query:{},headers:{'Idempotency-Key':'module-create-key'},
      body:{ code:'billing',name:'Billing v2',parentId:null,expectedVersion:1 } }), /IDEMPOTENCY_CONFLICT/);
    const patched = await handlers.patch_api_v1_platform_modules_recordId_({ operationId:'patch_api_v1_platform_modules_recordId_',actor,
      requestId:'module-patch-request',path:{recordId:dto.id},query:{},headers:{},
      body:{ expectedVersion:1,name:'Billing v2',serviceName:'billing-api' } });
    assert.equal(patched.status,200);
    assert.deepEqual(patched.body,{ ...dto,version:2,name:'Billing v2',serviceName:'billing-api' });
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='registry.module.updated' AND aggregate_version=4")).rows[0]?.request_id,
      'module-patch-request');
    const deleted = await handlers.delete_api_v1_platform_modules_recordId_({ operationId:'delete_api_v1_platform_modules_recordId_',actor,
      requestId:'module-delete-request',path:{recordId:dto.id},query:{},headers:{'If-Match':'"2"'} });
    assert.equal(deleted.status,200);
    assert.deepEqual(deleted.body,{ ...dto,version:3,state:'DELETED',name:'Billing v2',serviceName:'billing-api' });
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='registry.module.deleted' AND aggregate_version=5")).rows[0]?.request_id,
      'module-delete-request');
    const counts = await fixture.pool.query<{ nodes:number; events:number }>(`SELECT
      (SELECT count(*)::int FROM foundation.registry_node WHERE category='MODULE') nodes,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='registry:module') events`);
    assert.deepEqual(counts.rows[0],{nodes:2,events:4});
  } finally { await fixture.close(); }
});

test('platform resource API preserves contract code and MENU/ACTION type across idempotent create, patch, listing, and delete', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const handlers = createPlatformRegistryApiHandlers(makeService(fixture.pool));
    const created = await handlers.post_api_v1_platform_resources({operationId:'post_api_v1_platform_resources',actor,
      requestId:'resource-create-request',path:{},query:{},headers:{'Idempotency-Key':'resource-create-key'},
      body:{code:'sales-menu',label:'Sales',type:'MENU',clientType:'web',parentId:null,pagePath:'/sales',icon:'sales-icon',glyph:'sales-glyph',expectedVersion:1}});
    assert.equal(created.status,201);
    const resource = created.body as {id:string;version:number;state:string;parentId:string|null;label:string;code:string;type:string;
      clientType:string;pagePath:string;icon:string;glyph:string;orderKey:string};
    assert.deepEqual(created.body,{id:resource.id,version:1,state:'ACTIVE',parentId:null,label:'Sales',code:'sales-menu',type:'MENU',
      clientType:'web',pagePath:'/sales',icon:'sales-icon',glyph:'sales-glyph',orderKey:'sales-menu'});
    assert.deepEqual(await handlers.post_api_v1_platform_resources({operationId:'post_api_v1_platform_resources',actor,
      requestId:'resource-create-replay',path:{},query:{},headers:{'Idempotency-Key':'resource-create-key'},
      body:{code:'sales-menu',label:'Sales',type:'MENU',clientType:'web',parentId:null,pagePath:'/sales',icon:'sales-icon',glyph:'sales-glyph',expectedVersion:1}}),created);

    const page = await handlers.get_api_v1_platform_resources({operationId:'get_api_v1_platform_resources',actor,
      requestId:'resource-page-request',path:{},query:{limit:10},headers:{}});
    assert.deepEqual(page.body,{items:[created.body],nextCursor:null,requestId:'resource-page-request'});
    const patched = await handlers.patch_api_v1_platform_resources_recordId_({operationId:'patch_api_v1_platform_resources_recordId_',actor,
      requestId:'resource-patch-request',path:{recordId:resource.id},query:{},headers:{},
      body:{expectedVersion:1,code:'sales-action',label:'Sales action',type:'ACTION',clientType:'web-admin',pagePath:'/sales/action',icon:'action-icon',glyph:'action-glyph'}});
    assert.deepEqual(patched.body,{...resource,version:2,code:'sales-action',label:'Sales action',type:'ACTION',clientType:'web-admin',
      pagePath:'/sales/action',icon:'action-icon',glyph:'action-glyph'});
    const deleted = await handlers.delete_api_v1_platform_resources_recordId_({operationId:'delete_api_v1_platform_resources_recordId_',actor,
      requestId:'resource-delete-request',path:{recordId:resource.id},query:{},headers:{'If-Match':'"2"'}});
    assert.deepEqual(deleted.body,{...resource,version:3,state:'DELETED',code:'sales-action',label:'Sales action',type:'ACTION',
      clientType:'web-admin',pagePath:'/sales/action',icon:'action-icon',glyph:'action-glyph'});
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='registry.resource.updated'")).rows[0]?.request_id,
      'resource-patch-request');
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='registry.resource.deleted'")).rows[0]?.request_id,
      'resource-delete-request');
    assert.equal((await fixture.pool.query("SELECT code FROM foundation.registry_node WHERE category='RESOURCE' AND id=$1",[resource.id])).rows[0]?.code,
      'sales-action');
  } finally { await fixture.close(); }
});

test('registry migration persists separate trees, derives paths, versions mutations and atomically writes audit/outbox', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const service = makeService(fixture.pool);
    const module = await service.createModule(actor, { parentId: null, name: 'Sales', code: 'sales', serviceName: 'sales-api', description: null, orderKey: 'a', expectedTreeVersion: 1 });
    const child = await service.createModule(actor, { parentId: module.node.id, name: 'Reports', code: 'reports', serviceName: null, description: null, orderKey: 'b', expectedTreeVersion: 2 });
    const resource = await service.createResource(actor, { parentId: null, name: 'Sales', clientType: 'web', resType: 'menu', pagePath: '/sales', icon: null, glyph: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
    const inactiveResource = await service.updateResource(actor, { id: resource.node.id, state: 'INACTIVE', expectedNodeVersion: 1, expectedTreeVersion: 2 });
    assert.equal(inactiveResource.node.state, 'INACTIVE');
    await service.deleteResource(actor, { id: resource.node.id, expectedNodeVersion: 2, expectedTreeVersion: 3 });
    const group = await service.createDatasourceGroup(actor, { parentId: null, name: 'Production', description: null, orderKey: 'a', expectedTreeVersion: 1 });
    const source = await service.createDatasourceSource(actor, { parentId: group.node.id, name: 'Sales DB', adapterType: 'postgres', poolPolicy: { maxPoolSize: 10 }, description: null, orderKey: 'a', expectedTreeVersion: 2 });
    const renamedSource = await service.updateDatasource(actor, { id: source.node.id, name: 'Sales Primary DB', expectedNodeVersion: 1, expectedTreeVersion: 3 });
    assert.equal(renamedSource.node.name, 'Sales Primary DB');
    await service.deleteDatasource(actor, { id: source.node.id, expectedNodeVersion: 2, expectedTreeVersion: 4 });
    await service.deleteDatasource(actor, { id: group.node.id, expectedNodeVersion: 1, expectedTreeVersion: 5 });
    assert.notEqual(module.node.id, resource.node.id);
    assert.deepEqual(child.path, [module.node.id, child.node.id]);
    assert.equal(source.node.category === 'DATASOURCE' && source.node.nodeType === 'SOURCE', true);
    assert.equal(JSON.stringify(source).includes('secretRef'), false);
    const unsafeColumns = await fixture.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema='foundation' AND table_name='registry_node' AND column_name IN ('jdbc_url','username','password','secret_ref','init_sql','connection_test_query')`);
    assert.deepEqual(unsafeColumns.rows, []);
    const rows = await fixture.pool.query<{ count: number; audit: number; outbox: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.registry_node) count,
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id LIKE 'registry:%') audit,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id LIKE 'registry:%') outbox`);
    assert.deepEqual(rows.rows[0], { count: 5, audit: 10, outbox: 10 });
  } finally { await fixture.close(); }
});

test('T20 registry categories isolate identical IDs and return stable orderKey/id sibling order', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const categories = ['MODULE', 'RESOURCE', 'DATASOURCE'] as const;
    for (const category of categories) {
      for (const node of [
        { id: 't20-root', parentId: null, orderKey: 'root' },
        { id: 't20-z', parentId: 't20-root', orderKey: 'same' },
        { id: 't20-a', parentId: 't20-root', orderKey: 'same' },
        { id: 't20-later', parentId: 't20-root', orderKey: 'z' },
      ]) {
        await fixture.pool.query(`INSERT INTO foundation.registry_node
          (category,id,parent_id,node_type,name,order_key,state,version,code,client_type,res_type,adapter_type,secret_configured)
          VALUES($1,$2,$3,$4,$2,$5,'ACTIVE',1,$6,$7,$8,$9,$10)`, [
          category, node.id, node.parentId, category === 'DATASOURCE' ? 'GROUP' : null, node.orderKey,
          category === 'MODULE' ? `code-${node.id}` : null,
          category === 'RESOURCE' ? 'web' : null,
          category === 'RESOURCE' ? 'MENU' : null,
          null, null,
        ]);
      }
    }

    const service = makeService(fixture.pool);
    for (const category of categories) {
      const result = await service.list(actor, category, 't20-root');
      assert.deepEqual(result.entries.map(entry => [entry.node.category, entry.node.id]), [
        [category, 't20-root'], [category, 't20-a'], [category, 't20-z'], [category, 't20-later'],
      ]);
      assert.deepEqual(result.entries.slice(1).map(entry => entry.node.orderKey), ['same', 'same', 'z']);
    }
  } finally { await fixture.close(); }
});

test('registry authorization, category parent constraints, optimistic versions and outbox rollback fail closed', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool, ['module:manage']);
    const service = makeService(fixture.pool);
    const root = await service.createModule(actor, { parentId: null, name: 'root', code: 'root', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
    const renamed = await service.updateModule(actor, { id: root.node.id, name: 'renamed', expectedNodeVersion: 1, expectedTreeVersion: 2 });
    assert.equal(renamed.node.name, 'renamed');
    await assert.rejects(service.createResource(actor, { parentId: null, name: 'Denied', clientType: null, resType: null, pagePath: null, icon: null, glyph: null, description: null, orderKey: 'a', expectedTreeVersion: 1 }), /FORBIDDEN/);
    await assert.rejects(service.createModule(actor, { parentId: root.node.id, name: 'stale', code: 'stale', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 }), /VERSION_CONFLICT/);
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,parent_id,name,order_key,state,version)
      VALUES('RESOURCE','cross-parent','${root.node.id}','invalid','a','ACTIVE',1)`), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && ['23503','23514'].includes(String(error.code)));
    await fixture.pool.query(`CREATE FUNCTION foundation.reject_registry_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.aggregate_id='registry:module' AND NEW.type='registry.module.created' THEN RAISE EXCEPTION 'injected-registry-outbox'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_registry_outbox BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.reject_registry_outbox()`);
    await assert.rejects(service.createModule(actor, { parentId: null, name: 'rollback', code: 'rollback', serviceName: null, description: null, orderKey: 'z', expectedTreeVersion: 3 }), /injected-registry-outbox/);
    await fixture.pool.query('DROP TRIGGER reject_registry_outbox ON foundation.outbox; DROP FUNCTION foundation.reject_registry_outbox()');
    const counts = await fixture.pool.query<{ nodes: number; version: number }>("SELECT (SELECT count(*)::int FROM foundation.registry_node WHERE category='MODULE') nodes,(SELECT version::int FROM foundation.registry_tree WHERE category='MODULE') version");
    assert.deepEqual(counts.rows[0], { nodes: 1, version: 3 });
  } finally { await fixture.close(); }
});

test('registry reference creation serializes with node deletion and cannot leave a dangling reference', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const service = makeService(fixture.pool);
    const node = await service.createModule(actor, { parentId: null, name: 'bound', code: 'bound', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
    const outcomes = await Promise.allSettled([
      service.deleteModule(actor, { id: node.node.id, expectedNodeVersion: 1, expectedTreeVersion: 2 }),
      fixture.pool.query("INSERT INTO foundation.registry_reference(category,node_id,reference_type,reference_id) VALUES('MODULE',$1,'route','orders')", [node.node.id]),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1, 'only deletion or binding creation can commit');
    assert.equal(outcomes.filter(result => result.status === 'rejected').length, 1);
    const state = await fixture.pool.query<{ state: string; reference_count: number }>(`SELECT n.state,(SELECT count(*)::int FROM foundation.registry_reference r WHERE r.category=n.category AND r.node_id=n.id) reference_count
      FROM foundation.registry_node n WHERE n.category='MODULE' AND n.id=$1`, [node.node.id]);
    assert.equal((state.rows[0]!.state === 'DELETED' && state.rows[0]!.reference_count === 0) ||
      (state.rows[0]!.state === 'ACTIVE' && state.rows[0]!.reference_count === 1), true);
  } finally { await fixture.close(); }
});

test('referenced registry nodes cannot be deactivated through service or direct SQL', async () => {
  const fixture = await createPgFixture();
  try {
    await seedAdmin(fixture.pool);
    const service = makeService(fixture.pool);
    const node = await service.createModule(actor, { parentId: null, name: 'bound', code: 'bound', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
    await fixture.pool.query("INSERT INTO foundation.registry_reference(category,node_id,reference_type,reference_id) VALUES('MODULE',$1,'route','orders')", [node.node.id]);
    await assert.rejects(service.updateModule(actor, { id: node.node.id, state: 'INACTIVE', expectedNodeVersion: 1, expectedTreeVersion: 2 }), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'INVALID_TREE');
    await assert.rejects(fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE' WHERE category='MODULE' AND id=$1", [node.node.id]),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    const persisted = await fixture.pool.query<{ state: string }>('SELECT state FROM foundation.registry_node WHERE category=$1 AND id=$2', ['MODULE',node.node.id]);
    assert.equal(persisted.rows[0]!.state, 'ACTIVE');
  } finally { await fixture.close(); }
});

test('registry database constraints reject malformed datasource discriminators and policy fields', async () => {
  const fixture = await createPgFixture();
  try {
    const cases: readonly { readonly id: string; readonly nodeType: string | null; readonly adapter: string | null; readonly pool: object | null; readonly description: string | null }[] = [
      { id: 'null-kind', nodeType: null, adapter: null, pool: null, description: null },
      { id: 'blank-adapter', nodeType: 'SOURCE', adapter: ' ', pool: null, description: null },
      { id: 'long-adapter', nodeType: 'SOURCE', adapter: 'a'.repeat(129), pool: null, description: null },
      { id: 'bad-policy', nodeType: 'SOURCE', adapter: 'pg', pool: { minIdle: 2, maxPoolSize: 1 }, description: null },
      { id: 'bad-number', nodeType: 'SOURCE', adapter: 'pg', pool: { maxPoolSize: 9_007_199_254_740_992 }, description: null },
      { id: 'oversized-pool', nodeType: 'SOURCE', adapter: 'pg', pool: { maxPoolSize: 1_001 }, description: null },
      { id: 'oversized-timeout', nodeType: 'SOURCE', adapter: 'pg', pool: { connectionTimeoutMs: 300_001 }, description: null },
      { id: 'oversized-lifetime', nodeType: 'SOURCE', adapter: 'pg', pool: { maxLifetimeMs: 2_592_000_001 }, description: null },
      { id: 'blank-description', nodeType: 'GROUP', adapter: null, pool: null, description: '   ' },
    ];
    for (const item of cases) {
      await assert.rejects(fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,pool_policy,secret_configured,description)
        VALUES('DATASOURCE',$1,$2,'name','a','ACTIVE',1,$3,$4::jsonb,CASE WHEN $2='SOURCE' THEN true ELSE NULL END,$5)`,
      [item.id,item.nodeType,item.adapter,item.pool === null ? null : JSON.stringify(item.pool),item.description]),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    }
  } finally { await fixture.close(); }
});

test('registry database tree guard rejects cycles and active children under inactive parents', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.registry_node(category,id,parent_id,name,order_key,state,version) VALUES('MODULE','inactive-parent',NULL,'parent','a','INACTIVE',1)");
    await assert.rejects(fixture.pool.query("INSERT INTO foundation.registry_node(category,id,parent_id,name,order_key,state,version) VALUES('MODULE','active-child','inactive-parent','child','a','ACTIVE',1)"),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    await fixture.pool.query("INSERT INTO foundation.registry_node(category,id,parent_id,name,order_key,state,version) VALUES('MODULE','cycle-a',NULL,'a','b','ACTIVE',1),('MODULE','cycle-b',NULL,'b','c','ACTIVE',1)");
    await fixture.pool.query("UPDATE foundation.registry_node SET parent_id='cycle-b' WHERE category='MODULE' AND id='cycle-a'");
    await assert.rejects(fixture.pool.query("UPDATE foundation.registry_node SET parent_id='cycle-a' WHERE category='MODULE' AND id='cycle-b'"),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    await fixture.pool.query("INSERT INTO foundation.registry_node(category,id,parent_id,name,order_key,state,version) VALUES('MODULE','disable-parent',NULL,'parent','d','ACTIVE',1),('MODULE','disable-child','disable-parent','child','d','ACTIVE',1)");
    await assert.rejects(fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE' WHERE category='MODULE' AND id='disable-parent'"),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  } finally { await fixture.close(); }
});
