import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { TenantError } from '@ts-foundation/tenant-core';
import { dispatchTenantApi } from '@ts-foundation/tenant-contracts';
import { PgSessionIdentityAdapter } from '../../packages/tenant-postgres/src/identity-adapter.js';
import { PgDatasourceBindingService } from '../../packages/tenant-postgres/src/datasource-binding-service.js';
import { PgDatasourceBindingRepository } from '../../packages/tenant-postgres/src/datasource-binding-repository.js';
import { createTenantModuleRouteApiHandlers } from '../../packages/tenant-postgres/src/tenant-api-handlers.js';
import { createPgFixture } from './fixture.js';

test('datasource binding repository rejects malformed persisted JSON policy and rule values', async () => {
  const base = { id:'binding',tenant_id:'tenant',module_id:'module',alias:'primary',source_id:null,
    fallback_order:'TENANT_FIRST',is_default:false,build_state:null,state:'ACTIVE',version:1 };
  for (const row of [
    { ...base,pool_policy_override:{ maxPoolSize:2,minIdle:3 },matched_rule:null },
    { ...base,pool_policy_override:null,matched_rule:'FORGED' },
  ]) {
    const repository = new PgDatasourceBindingRepository(async () => ({ rows:[row],rowCount:1 }) as never);
    await assert.rejects(repository.getExact('tenant','module','primary'), { code:'INVALID_TREE' });
  }
});

test('ordered datasource binding page index is built concurrently on populated tables',async()=>{
  const fixture=await createPgFixture('052z-datasource-binding-ordered-page-index-build.sql');
  try{
    const transactional=readFileSync('packages/tenant-postgres/migrations/052-datasource-binding-ordered-page-index.sql','utf8');
    assert.doesNotMatch(transactional,/CREATE INDEX\s+(?!CONCURRENTLY)/i,
      'the numbered migration must not block writes while indexing existing bindings');
    const build=readFileSync('packages/tenant-postgres/migrations/052z-datasource-binding-ordered-page-index-build.sql','utf8');
    assert.match(build,/CREATE INDEX CONCURRENTLY datasource_binding_tenant_module_alias_id_page_idx/i);
    assert.doesNotMatch(build,/^\s*(BEGIN|COMMIT)\s*;/im,
      'concurrent index creation must run outside a transaction block');

    await seedTenantAndRegistry(fixture.pool);
    for(let index=0;index<10;index++){
      await fixture.pool.query(`INSERT INTO foundation.datasource_binding
        (id,tenant_id,module_id,alias,source_id,fallback_order,is_default,build_state,state,version)
        VALUES($1,'binding-target','binding-module',$2,NULL,'TENANT_FIRST',false,NULL,$3,1)`,
        [`ordered-page-index-${index}`,`alias-${index}`,index===9?'DELETED':'ACTIVE']);
    }
    await fixture.pool.query(build);
    const index=await fixture.pool.query<{valid:boolean;definition:string}>(`SELECT x.indisvalid AS valid,pg_get_indexdef(i.oid) AS definition
      FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
      WHERE x.indrelid='foundation.datasource_binding'::regclass
      AND i.relname='datasource_binding_tenant_module_alias_id_page_idx'`);
    assert.equal(index.rowCount,1);
    assert.equal(index.rows[0]?.valid,true);
    assert.match(index.rows[0]?.definition??'',/tenant_id, module_id COLLATE "C", alias COLLATE "C", id COLLATE "C"/);
    assert.match(index.rows[0]?.definition??'',/WHERE \(state <> 'DELETED'::text\)/);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.datasource_binding')).rows[0]?.count,10);
  }finally{await fixture.close();}
});

test('datasource binding page index is upgraded online without blocking writes',async()=>{
  const legacy=await createPgFixture('038z-datasource-binding-page-index-build.sql');
  try{
    const transactional=readFileSync('packages/tenant-postgres/migrations/038-datasource-binding-page-index.sql','utf8');
    assert.doesNotMatch(transactional,/CREATE INDEX datasource_binding_tenant_id_id_idx\s/,
      'the migration must not build a blocking index on the populated binding table');
    const build=readFileSync('packages/tenant-postgres/migrations/038z-datasource-binding-page-index-build.sql','utf8');
    const drop=readFileSync('packages/tenant-postgres/migrations/038z-datasource-binding-page-index-drop.sql','utf8');
    const rename=readFileSync('packages/tenant-postgres/migrations/038z-datasource-binding-page-index-rename.sql','utf8');
    assert.match(build,/CREATE INDEX CONCURRENTLY datasource_binding_tenant_id_id_v2/);
    assert.doesNotMatch(build,/^\s*(BEGIN|COMMIT)\s*;/m);
    assert.match(drop,/DROP INDEX CONCURRENTLY IF EXISTS foundation\.datasource_binding_tenant_id_id_idx/);
    assert.match(rename,/ALTER INDEX foundation\.datasource_binding_tenant_id_id_v2 RENAME TO datasource_binding_tenant_id_id_idx/);

    await seedTenantAndRegistry(legacy.pool);
    for(let index=0;index<10;index++){
      await legacy.pool.query(`INSERT INTO foundation.datasource_binding
        (id,tenant_id,module_id,alias,source_id,fallback_order,is_default,build_state,state,version)
        VALUES($1,'binding-target','binding-module',$2,NULL,'TENANT_FIRST',false,NULL,'ACTIVE',1)`,[`page-index-${index}`,`alias-${index}`]);
    }
    await legacy.pool.query('CREATE INDEX datasource_binding_tenant_id_id_idx ON foundation.datasource_binding(tenant_id,id)');
    await legacy.pool.query(build);
    const both=await legacy.pool.query<{name:string;valid:boolean}>(`SELECT i.relname AS name,x.indisvalid AS valid
      FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid='foundation.datasource_binding'::regclass
      AND i.relname IN ('datasource_binding_tenant_id_id_idx','datasource_binding_tenant_id_id_v2') ORDER BY i.relname`);
    assert.deepEqual(both.rows,[{name:'datasource_binding_tenant_id_id_idx',valid:true},{name:'datasource_binding_tenant_id_id_v2',valid:true}]);
    await legacy.pool.query(drop);
    await legacy.pool.query(rename);
    const final=await legacy.pool.query<{name:string;valid:boolean;definition:string}>(`SELECT i.relname AS name,x.indisvalid AS valid,
      pg_get_indexdef(i.oid) AS definition FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
      WHERE x.indrelid='foundation.datasource_binding'::regclass AND i.relname='datasource_binding_tenant_id_id_idx'`);
    assert.equal(final.rows[0]?.valid,true);
    assert.match(final.rows[0]?.definition??'',/tenant_id, id/);
    assert.equal((await legacy.pool.query('SELECT count(*)::int AS count FROM foundation.datasource_binding')).rows[0]?.count,10);
  }finally{await legacy.close();}
});

test('PostgreSQL binding lifecycle persists exact identity and protects registry references', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenantAndRegistry(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const created = await service.create(actor, {
      tenantId: 'binding-target', moduleId: 'binding-module', alias: 'orders', sourceId: 'binding-source',
      fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null,
    });

    assert.deepEqual(created, {
      id: created.id, tenantId: 'binding-target', moduleId: 'binding-module', alias: 'orders', sourceId: 'binding-source',
      fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null, state: 'ACTIVE', version: 1,
    });
    assert.deepEqual(await service.list(actor, 'binding-target'), [created]);

    const references = await fixture.pool.query<{ category: string; node_id: string; reference_type: string; reference_id: string }>(
      'SELECT category,node_id,reference_type,reference_id FROM foundation.registry_reference ORDER BY category,node_id');
    assert.deepEqual(references.rows, [
      { category: 'DATASOURCE', node_id: 'binding-source', reference_type: 'datasource-binding-source', reference_id: created.id },
      { category: 'MODULE', node_id: 'binding-module', reference_type: 'datasource-binding-module', reference_id: created.id },
    ]);

    await assert.rejects(fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE',version=version+1 WHERE category='MODULE' AND id='binding-module'"));
    await assert.rejects(fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE',version=version+1 WHERE category='DATASOURCE' AND id='binding-source'"));

    const disabled = await service.disable(actor, { tenantId: created.tenantId, bindingId: created.id, expectedVersion: created.version });
    assert.equal(disabled.state, 'INACTIVE');
    assert.equal(disabled.version, 2);
    assert.deepEqual((await fixture.pool.query('SELECT category,node_id FROM foundation.registry_reference')).rows, []);
    await fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE',version=version+1 WHERE category='MODULE' AND id='binding-module'");
    await fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE',version=version+1 WHERE category='DATASOURCE' AND id='binding-source'");

    const events = await fixture.pool.query<{ audit_count: number; outbox_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id=$1) audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id=$1) outbox_count`, [`datasource-binding:${created.id}`]);
    assert.deepEqual(events.rows[0], { audit_count: 2, outbox_count: 2 });
    const payloads = await fixture.pool.query<{ payload: Record<string, unknown> }>("SELECT payload FROM foundation.outbox WHERE aggregate_id=$1 ORDER BY aggregate_version", [`datasource-binding:${created.id}`]);
    assert.deepEqual(Object.keys(payloads.rows[0]!.payload).sort(), ['alias', 'bindingId', 'moduleId', 'tenantId']);
    const sensitiveColumns = await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM information_schema.columns
      WHERE table_schema='foundation' AND table_name='datasource_binding' AND column_name ~* '(secret|password|jdbc|credential|other_config)'`);
    assert.equal(sensitiveColumns.rows[0]?.count, 0);
  } finally { await fixture.close(); }
});

test('binding creation idempotency replays the committed DTO only after current authorization', async () => {
  const fixture=await createPgFixture();
  try {
    await seedTenantAndRegistry(fixture.pool);
    const actor=await authorize(fixture.pool);
    const service=new PgDatasourceBindingService(fixture.pool,{clock:{now:()=>'2026-01-01T00:00:00.000Z'}});
    const input={tenantId:'binding-target',moduleId:'binding-module',alias:'idempotent-route',sourceId:'binding-source',
      fallbackOrder:'TENANT_FIRST' as const,isDefault:false,buildState:null};
    const options={requestId:'binding-create-request',idempotency:{key:'binding-create-key',inputHash:'a'.repeat(64)}};
    const created=await service.create(actor,input,options);
    const replay=await service.create(actor,input,{...options,requestId:'binding-replay-request'});
    assert.deepEqual(replay,created);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1',
      [`datasource-binding:${created.id}`])).rows[0]?.n,1);
    assert.equal((await fixture.pool.query('SELECT request_id FROM foundation.audit WHERE aggregate_id=$1',
      [`datasource-binding:${created.id}`])).rows[0]?.request_id,'binding-create-request');
    await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED' WHERE id='binding-admin-grant'");
    await assert.rejects(service.create(actor,input,options),{code:'FORBIDDEN'});
  } finally { await fixture.close(); }
});

test('PostgreSQL binding facade rejects malformed constructor dependencies', async () => {
  const fixture = await createPgFixture();
  try {
    assert.throws(() => new PgDatasourceBindingService(null as never, null as never), error => error instanceof TenantError && error.code === 'INVALID_INPUT');
    assert.throws(() => new PgDatasourceBindingService(fixture.pool, { clock: {} as never }), error => error instanceof TenantError && error.code === 'INVALID_INPUT');
  } finally { await fixture.close(); }
});

test('module route API returns authorized contract DTO pages with tenant-bound cursors', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool,{clock:{now:()=>'2026-01-01T00:00:00.000Z'}});
    const firstCreated = await service.create(actor,{tenantId:'binding-target',moduleId:'binding-module',alias:'route-a',sourceId:'binding-source',
      fallbackOrder:'TENANT_FIRST',isDefault:false,buildState:7,poolPolicyOverride:{maxPoolSize:8}});
    const secondCreated = await service.create(actor,{tenantId:'binding-target',moduleId:'binding-module-alt',alias:'route-b',sourceId:null,
      fallbackOrder:'MODULE_FIRST',isDefault:true,buildState:null});
    await fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
      VALUES ('zz-binding-alpha','binding-target','binding-module','alpha','binding-source','TENANT_FIRST',false,'ACTIVE',1),
        ('aa-binding-beta','binding-target','binding-module','beta','binding-source','TENANT_FIRST',false,'ACTIVE',1),
        ('00-binding-deleted','binding-target','binding-module-third','deleted','binding-source','TENANT_FIRST',false,'DELETED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
      VALUES('published-binding-route',$1,$2,'binding-source','EXACT',1)`,[firstCreated.id,firstCreated.version]);
    await service.create(actor,{tenantId:'binding-other',moduleId:'binding-module',alias:'route-other',sourceId:'binding-source-alt',
      fallbackOrder:'TENANT_FIRST',isDefault:false,buildState:null});
    const handlers = createTenantModuleRouteApiHandlers(service);
    const fullList = await service.list(actor,'binding-target');
    const positions = (items: readonly {moduleId:string;alias:string;id:string}[]) => items.map(({moduleId,alias,id})=>[moduleId,alias,id]);
    assert.deepEqual(positions(fullList),[
      ['binding-module','alpha','zz-binding-alpha'],['binding-module','beta','aa-binding-beta'],
      ['binding-module','route-a',firstCreated.id],['binding-module-alt','route-b',secondCreated.id],
    ],'the fixture reverses alias and ID order and excludes the DELETED row');
    const paged: Array<{moduleId:string;alias:string;id:string}> = [];
    let cursor: string | undefined;
    let firstBody: {items:readonly Record<string,unknown>[];nextCursor:string|null;requestId:string}|undefined;
    do {
      const page = await handlers.get_api_v1_tenants_tenantId_module_routes({operationId:'get_api_v1_tenants_tenantId_module_routes',actor,
        requestId:`route-page-${paged.length+1}`,path:{tenantId:'binding-target'},query:{limit:1,...(cursor?{cursor}:{})},headers:{}});
      const body = page.body as {items:readonly Record<string,unknown>[];nextCursor:string|null;requestId:string};
      assert.equal(body.items.length,1);
      if (!firstBody) firstBody=body;
      const item=body.items[0]!;
      paged.push({moduleId:item.moduleId as string,alias:item.alias as string,id:item.id as string});
      cursor=body.nextCursor ?? undefined;
    } while (cursor);
    assert.deepEqual(positions(paged),positions(fullList),'concatenated limit=1 pages exactly match the complete list without duplicates or omissions');
    assert.ok(firstBody?.nextCursor);
    assert.equal(firstBody?.requestId,'route-page-1');
    assert.equal(firstBody?.items[0]!.id,'zz-binding-alpha');
    assert.equal('tenantId' in firstBody!.items[0]!,false);
    assert.equal('buildState' in firstBody!.items[0]!,false);
    await service.update(actor,{tenantId:'binding-target',bindingId:firstCreated.id,expectedVersion:firstCreated.version,
      moduleId:firstCreated.moduleId,alias:firstCreated.alias,sourceId:firstCreated.sourceId,
      fallbackOrder:firstCreated.fallbackOrder,isDefault:firstCreated.isDefault,buildState:firstCreated.buildState,
      ...(firstCreated.poolPolicyOverride?{poolPolicyOverride:firstCreated.poolPolicyOverride}:{})});
    const afterEdit=await handlers.get_api_v1_tenants_tenantId_module_routes({operationId:'get_api_v1_tenants_tenantId_module_routes',actor,
      requestId:'route-page-after-edit',path:{tenantId:'binding-target'},query:{limit:100},headers:{}});
    const editedRoute=(afterEdit.body as {items:readonly Record<string,unknown>[]}).items.find(item=>item.id===firstCreated.id)!;
    assert.equal('matchedRule' in editedRoute,false,'a previous binding version is not shown as the current published route');
    await assert.rejects(handlers.get_api_v1_tenants_tenantId_module_routes({operationId:'get_api_v1_tenants_tenantId_module_routes',actor,
      requestId:'route-cross-tenant',path:{tenantId:'binding-other'},query:{limit:1,cursor:firstBody!.nextCursor!},headers:{}}),{code:'INVALID_INPUT'});
    assert.equal((await fixture.pool.query(`SELECT 1 FROM pg_indexes WHERE schemaname='foundation' AND tablename='datasource_binding'
      AND indexname='datasource_binding_tenant_id_id_idx'`)).rowCount,1);
    assert.equal((await fixture.pool.query(`SELECT 1 FROM pg_indexes WHERE schemaname='foundation' AND tablename='datasource_binding'
      AND indexname='datasource_binding_tenant_module_alias_id_page_idx'`)).rowCount,1);
  } finally { await fixture.close(); }
});

test('T22 module route API rejects invalid pool overrides with 422 and no persisted binding', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const handlers = createTenantModuleRouteApiHandlers(new PgDatasourceBindingService(fixture.pool,
      { clock: { now: () => '2026-01-01T00:00:00.000Z' } }));
    const invalidOverrides = [
      { maxPoolSize: 0 },
      { minIdle: -1 },
      { connectionTimeoutMs: 300_001 },
      { maxPoolSize: 2, minIdle: 3 },
    ];

    for (const [index, poolOverride] of invalidOverrides.entries()) {
      const requestId = `t22-invalid-pool-${index}`;
      const response = await dispatchTenantApi({
        method: 'POST', url: '/api/v1/tenants/binding-target/module-routes',
        headers: { 'Idempotency-Key': `t22-invalid-pool-key-${index}`, 'content-type': 'application/json' }, actor, requestId,
        body: { moduleId: 'binding-module', alias: `t22-invalid-${index}`, sourceId: 'binding-source',
          fallbackOrder: 'TENANT_FIRST', isDefault: false, poolOverride },
      }, invocation => {
        assert.equal(invocation.operationId, 'post_api_v1_tenants_tenantId_module_routes');
        if (invocation.operationId !== 'post_api_v1_tenants_tenantId_module_routes') {
          throw new Error(`unexpected operation: ${invocation.operationId}`);
        }
        return handlers.post_api_v1_tenants_tenantId_module_routes(
          invocation as Parameters<typeof handlers.post_api_v1_tenants_tenantId_module_routes>[0]);
      });

      assert.equal(response.status, 422, `override ${index} must use the canonical invalid-input status`);
      assert.deepEqual(response.body, {
        code: 'INVALID_INPUT', message: '请求格式无效', requestId, retryable: false,
      });
      assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.datasource_binding WHERE tenant_id=$1',
        ['binding-target'])).rows[0]?.n, 0, 'invalid pool settings must not leave a binding behind');
    }
  } finally { await fixture.close(); }
});

test('module route API creates idempotently with only create fields and request-correlated audit', async () => {
  const fixture=await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor=await authorize(fixture.pool);
    const service=new PgDatasourceBindingService(fixture.pool,{clock:{now:()=>'2026-01-01T00:00:00.000Z'}});
    const handlers=createTenantModuleRouteApiHandlers(service);
    const invocation={operationId:'post_api_v1_tenants_tenantId_module_routes' as const,actor,requestId:'route-create-request',
      path:{tenantId:'binding-target'},query:{},headers:{'Idempotency-Key':'route-create-key'},
      body:{moduleId:'binding-module',alias:'route-created',sourceId:'binding-source',fallbackOrder:'TENANT_FIRST' as const,isDefault:true,
        poolOverride:{maxPoolSize:12}}};
    const created=await handlers.post_api_v1_tenants_tenantId_module_routes(invocation);
    const replay=await handlers.post_api_v1_tenants_tenantId_module_routes({...invocation,requestId:'route-replay-request'});
    assert.equal(created.status,201);
    assert.deepEqual(replay.body,created.body);
    assert.equal((created.body as Record<string,unknown>).tenantId,undefined);
    assert.equal((created.body as Record<string,unknown>).buildState,undefined);
    await assert.rejects(handlers.post_api_v1_tenants_tenantId_module_routes({...invocation,
      body:{...invocation.body,alias:'different-intent'}}),{code:'IDEMPOTENCY_CONFLICT'});
    const audit=await fixture.pool.query<{request_id:string}>('SELECT request_id FROM foundation.audit WHERE aggregate_id=$1',
      [`datasource-binding:${(created.body as {id:string}).id}`]);
    assert.deepEqual(audit.rows,[{request_id:'route-create-request'}]);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.datasource_binding WHERE tenant_id=$1',
      ['binding-target'])).rows[0]?.n,1);
  } finally { await fixture.close(); }
});

test('module route API patches by binding version and deletes with a strong If-Match while auditing requestId', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool,{clock:{now:()=>'2026-01-01T00:00:00.000Z'}});
    const created = await service.create(actor,{tenantId:'binding-target',moduleId:'binding-module',alias:'route-edit',sourceId:'binding-source',
      fallbackOrder:'TENANT_FIRST',isDefault:false,buildState:9,poolPolicyOverride:{maxPoolSize:8}});
    const handlers=createTenantModuleRouteApiHandlers(service);
    const patched=await handlers.patch_api_v1_tenants_tenantId_module_routes_recordId_({
      operationId:'patch_api_v1_tenants_tenantId_module_routes_recordId_',actor,requestId:'route-patch-request',
      path:{tenantId:'binding-target',recordId:created.id},query:{},headers:{},
      body:{expectedVersion:1,alias:'route-edited',sourceId:null,fallbackOrder:'MODULE_FIRST',isDefault:true,poolOverride:{maxPoolSize:12}},
    });
    assert.deepEqual(patched.body,{id:created.id,version:2,state:'ACTIVE',alias:'route-edited',moduleId:'binding-module',sourceId:null,
      fallbackOrder:'MODULE_FIRST',isDefault:true,poolOverride:{maxPoolSize:12}});
    await assert.rejects(handlers.patch_api_v1_tenants_tenantId_module_routes_recordId_({
      operationId:'patch_api_v1_tenants_tenantId_module_routes_recordId_',actor,requestId:'route-stale-patch',
      path:{tenantId:'binding-target',recordId:created.id},query:{},headers:{},body:{expectedVersion:1,alias:'stale'},
    }),{code:'VERSION_CONFLICT'});
    const deleted=await handlers.delete_api_v1_tenants_tenantId_module_routes_recordId_({
      operationId:'delete_api_v1_tenants_tenantId_module_routes_recordId_',actor,requestId:'route-delete-request',
      path:{tenantId:'binding-target',recordId:created.id},query:{},headers:{'If-Match':'"2"'},
    });
    assert.deepEqual(deleted.body,{id:created.id,version:3,state:'INACTIVE',alias:'route-edited',moduleId:'binding-module',sourceId:null,
      fallbackOrder:'MODULE_FIRST',isDefault:true,poolOverride:{maxPoolSize:12}});
    const audits=await fixture.pool.query<{action:string;request_id:string}>(`SELECT action,request_id FROM foundation.audit
      WHERE aggregate_id=$1 AND action IN ('module-route.binding.updated','module-route.binding.disabled') ORDER BY aggregate_version`,
      [`datasource-binding:${created.id}`]);
    assert.deepEqual(audits.rows,[{action:'module-route.binding.updated',request_id:'route-patch-request'},
      {action:'module-route.binding.disabled',request_id:'route-delete-request'}]);
    await assert.rejects(handlers.delete_api_v1_tenants_tenantId_module_routes_recordId_({
      operationId:'delete_api_v1_tenants_tenantId_module_routes_recordId_',actor,requestId:'route-cross-tenant',
      path:{tenantId:'binding-other',recordId:created.id},query:{},headers:{'If-Match':'"2"'},
    }),{code:'NOT_FOUND'});
  } finally { await fixture.close(); }
});

test('PostgreSQL fallback honors the requested scope order and only the exact target override', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    for (const [alias, order, targetMax, tenantMax, moduleMax] of [
      ['tenant-choice', 'TENANT_FIRST', 6, 2, 3],
      ['module-choice', 'MODULE_FIRST', 7, 4, 5],
    ] as const) {
      await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module-alt', alias, sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null, poolPolicyOverride: { maxPoolSize: tenantMax } });
      await service.create(actor, { tenantId: 'binding-other', moduleId: 'binding-module', alias, sourceId: 'binding-source-alt', fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null, poolPolicyOverride: { maxPoolSize: moduleMax } });
      await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias, sourceId: null, fallbackOrder: order, isDefault: false, buildState: null, poolPolicyOverride: { maxPoolSize: targetMax } });
    }

    const tenantSelected = await service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'tenant-choice' });
    assert.equal(tenantSelected.matchedRule, 'TENANT_DEFAULT');
    assert.equal(tenantSelected.source.id, 'binding-source');
    assert.deepEqual(tenantSelected.poolPolicy, { maxPoolSize: 6, minIdle: 1 });
    const moduleSelected = await service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'module-choice' });
    assert.equal(moduleSelected.matchedRule, 'TENANT_DEFAULT');
    assert.equal(moduleSelected.source.id, 'binding-source');
    assert.deepEqual(moduleSelected.poolPolicy, { maxPoolSize: 7, minIdle: 1 });
    await service.create(actor, { tenantId: 'binding-other', moduleId: 'binding-module', alias: 'module-only', sourceId: 'binding-source-alt', fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null });
    await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'module-only', sourceId: null, fallbackOrder: 'MODULE_FIRST', isDefault: false, buildState: null });
    await assert.rejects(service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'module-only' }), { code: 'ROUTE_NOT_CONFIGURED' });
  } finally { await fixture.close(); }
});

test('same module and alias can resolve different exact sources for separate tenants', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'isolated', sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null });
    await service.create(actor, { tenantId: 'binding-other', moduleId: 'binding-module', alias: 'isolated', sourceId: 'binding-source-alt', fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null });
    const target = await service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'isolated' });
    const other = await service.preview(actor, { tenantId: 'binding-other', moduleId: 'binding-module', alias: 'isolated' });
    assert.deepEqual([target.matchedRule, target.source.id, other.matchedRule, other.source.id], ['EXACT', 'binding-source', 'EXACT', 'binding-source-alt']);
    const outcomes = await Promise.allSettled([
      service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'race-unique', sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null }),
      service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'race-unique', sourceId: 'binding-source-alt', fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null }),
      service.create(actor, { tenantId: 'binding-other', moduleId: 'binding-module', alias: 'race-unique', sourceId: 'binding-source-alt', fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null }),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 2);
    const duplicate = outcomes.find(result => result.status === 'rejected');
    assert.ok(duplicate?.status === 'rejected' && duplicate.reason instanceof TenantError && duplicate.reason.code === 'INVALID_TREE');
    const racedRows = await fixture.pool.query<{ count: number }>("SELECT count(*)::int AS count FROM foundation.datasource_binding WHERE alias='race-unique'");
    assert.equal(racedRows.rows[0]?.count, 2);
  } finally { await fixture.close(); }
});

test('PostgreSQL default ambiguity, missing route, and disabled candidates fail closed', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const candidate = await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module-alt', alias: 'ambiguous', sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null });
    const second = await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module-third', alias: 'ambiguous', sourceId: 'binding-source-alt', fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null });
    await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'ambiguous', sourceId: null, fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null });
    await assert.rejects(service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'ambiguous' }), error => error instanceof TenantError && error.code === 'CONFLICT');

    const unrelated = await service.create(actor, { tenantId: 'binding-outsider', moduleId: 'binding-module-third', alias: 'missing', sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null });
    await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'missing', sourceId: null, fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null });
    await assert.rejects(service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'missing' }), error => error instanceof TenantError && error.code === 'ROUTE_NOT_CONFIGURED');

    await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module-alt', alias: 'source-less-tenant-first', sourceId: null, fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null });
    await service.create(actor, { tenantId: 'binding-other', moduleId: 'binding-module', alias: 'source-less-tenant-first', sourceId: 'binding-source-alt', fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null });
    await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'source-less-tenant-first', sourceId: null, fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null });
    await assert.rejects(service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'source-less-tenant-first' }),
      error => error instanceof TenantError && error.code === 'ROUTE_NOT_CONFIGURED');

    await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module-alt', alias: 'source-less-module-first', sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null });
    await service.create(actor, { tenantId: 'binding-other', moduleId: 'binding-module', alias: 'source-less-module-first', sourceId: null, fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null });
    await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'source-less-module-first', sourceId: null, fallbackOrder: 'MODULE_FIRST', isDefault: false, buildState: null });
    const moduleFirstTenantFallback = await service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'source-less-module-first' });
    assert.deepEqual([moduleFirstTenantFallback.matchedRule, moduleFirstTenantFallback.source.id], ['TENANT_DEFAULT', 'binding-source']);

    await service.disable(actor, { tenantId: candidate.tenantId, bindingId: candidate.id, expectedVersion: candidate.version });
    await service.disable(actor, { tenantId: second.tenantId, bindingId: second.id, expectedVersion: second.version });
    await assert.rejects(service.preview(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'ambiguous' }), error => error instanceof TenantError && error.code === 'ROUTE_NOT_CONFIGURED');
    assert.equal(unrelated.state, 'ACTIVE');
  } finally { await fixture.close(); }
});

test('PostgreSQL binding update uses compare-and-set and moves registry references atomically', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const created = await service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'cas', sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: 12 });
    const updated = await service.update(actor, { tenantId: created.tenantId, bindingId: created.id, expectedVersion: created.version,
      moduleId: 'binding-module-alt', alias: 'cas-renamed', sourceId: 'binding-source-alt', fallbackOrder: 'MODULE_FIRST', isDefault: false, buildState: 13,
      poolPolicyOverride: { minIdle: 2 } });
    assert.equal(updated.version, 2);
    assert.deepEqual(updated.poolPolicyOverride, { minIdle: 2 });
    await assert.rejects(service.update(actor, { tenantId: created.tenantId, bindingId: created.id, expectedVersion: created.version,
      moduleId: 'binding-module-alt', alias: 'cas-renamed', sourceId: 'binding-source-alt', fallbackOrder: 'MODULE_FIRST', isDefault: false, buildState: 13,
      poolPolicyOverride: { minIdle: 2 } }), error => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
    const references = await fixture.pool.query<{ category: string; node_id: string }>("SELECT category,node_id FROM foundation.registry_reference WHERE reference_id=$1 ORDER BY category", [created.id]);
    assert.deepEqual(references.rows, [
      { category: 'DATASOURCE', node_id: 'binding-source-alt' },
      { category: 'MODULE', node_id: 'binding-module-alt' },
    ]);
  } finally { await fixture.close(); }
});

test('PostgreSQL binding write rolls back when paired outbox insertion fails', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    await fixture.pool.query(`CREATE FUNCTION foundation.reject_datasource_binding_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.type LIKE 'module-route.binding.%' THEN RAISE EXCEPTION 'injected-binding-outbox-failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_datasource_binding_outbox BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.reject_datasource_binding_outbox()`);
    await assert.rejects(service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'rollback', sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null }), /injected-binding-outbox-failure/);
    await fixture.pool.query('DROP TRIGGER reject_datasource_binding_outbox ON foundation.outbox; DROP FUNCTION foundation.reject_datasource_binding_outbox()');
    const state = await fixture.pool.query<{ binding_count: number; reference_count: number; audit_count: number; outbox_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.datasource_binding WHERE tenant_id='binding-target') binding_count,
      (SELECT count(*)::int FROM foundation.registry_reference WHERE reference_type LIKE 'datasource-binding-%') reference_count,
      (SELECT count(*)::int FROM foundation.audit WHERE action LIKE 'module-route.binding.%') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE type LIKE 'module-route.binding.%') outbox_count`);
    assert.deepEqual(state.rows[0], { binding_count: 0, reference_count: 0, audit_count: 0, outbox_count: 0 });
  } finally { await fixture.close(); }
});

test('unauthorized PostgreSQL binding writes produce no persistent side effects', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const identity = new PgSessionIdentityAdapter(fixture.pool);
    await identity.registerSubject('binding-unauthorized');
    const actor = { ...await identity.verify(await identity.issueSession('binding-unauthorized', 60_000)), selectedTenantId: 'binding-target' };
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    await assert.rejects(service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'forbidden', sourceId: null, fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null }), error => error instanceof TenantError && error.code === 'FORBIDDEN');
    const state = await fixture.pool.query<{ binding_count: number; reference_count: number; audit_count: number; outbox_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.datasource_binding) binding_count,
      (SELECT count(*)::int FROM foundation.registry_reference WHERE reference_type LIKE 'datasource-binding-%') reference_count,
      (SELECT count(*)::int FROM foundation.audit WHERE action LIKE 'module-route.binding.%') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE type LIKE 'module-route.binding.%') outbox_count`);
    assert.deepEqual(state.rows[0], { binding_count: 0, reference_count: 0, audit_count: 0, outbox_count: 0 });
  } finally { await fixture.close(); }
});

test('concurrent binding creation and datasource deactivation have only valid terminal states', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const outcomes = await Promise.allSettled([
      service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'race', sourceId: 'binding-source', fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null }),
      fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE',version=version+1 WHERE category='DATASOURCE' AND id='binding-source'")
        .then(() => 'deactivated'),
    ]);
    const binding = await fixture.pool.query<{ state: string; reference_count: number }>(`SELECT b.state,
      (SELECT count(*)::int FROM foundation.registry_reference r WHERE r.reference_id=b.id AND r.category='DATASOURCE') reference_count
      FROM foundation.datasource_binding b WHERE b.tenant_id='binding-target' AND b.alias='race'`);
    const source = await fixture.pool.query<{ state: string }>("SELECT state FROM foundation.registry_node WHERE category='DATASOURCE' AND id='binding-source'");
    if (binding.rowCount === 1) {
      assert.equal(binding.rows[0]?.state, 'ACTIVE');
      assert.equal(binding.rows[0]?.reference_count, 1);
      assert.equal(source.rows[0]?.state, 'ACTIVE');
    } else {
      assert.equal(source.rows[0]?.state, 'INACTIVE');
    }
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(result => result.status === 'rejected').length, 1);
  } finally { await fixture.close(); }
});

test('concurrent binding creation and module deactivation have only valid terminal states', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgDatasourceBindingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const outcomes = await Promise.allSettled([
      service.create(actor, { tenantId: 'binding-target', moduleId: 'binding-module', alias: 'module-race', sourceId: null, fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null }),
      fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE',version=version+1 WHERE category='MODULE' AND id='binding-module'")
        .then(() => 'deactivated'),
    ]);
    const binding = await fixture.pool.query<{ state: string; reference_count: number }>(`SELECT b.state,
      (SELECT count(*)::int FROM foundation.registry_reference r WHERE r.reference_id=b.id AND r.category='MODULE') reference_count
      FROM foundation.datasource_binding b WHERE b.tenant_id='binding-target' AND b.alias='module-race'`);
    const module = await fixture.pool.query<{ state: string }>("SELECT state FROM foundation.registry_node WHERE category='MODULE' AND id='binding-module'");
    if (binding.rowCount === 1) {
      assert.equal(binding.rows[0]?.state, 'ACTIVE');
      assert.equal(binding.rows[0]?.reference_count, 1);
      assert.equal(module.rows[0]?.state, 'ACTIVE');
    } else {
      assert.equal(module.rows[0]?.state, 'INACTIVE');
    }
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(result => result.status === 'rejected').length, 1);
  } finally { await fixture.close(); }
});

test('database rejects cross-category targets and invalid or sensitive pool override fields', async () => {
  const fixture = await createPgFixture();
  try {
    await seedRouteTopology(fixture.pool);
    const insert = (id: string, alias: string, sourceId: string | null, policy: unknown, tenantId = 'binding-target', buildState: number | null = null) => fixture.pool.query(`INSERT INTO foundation.datasource_binding
      (id,tenant_id,module_id,alias,source_id,fallback_order,is_default,build_state,state,version,pool_policy_override)
      VALUES($1,$5,'binding-module',$2,$3,'TENANT_FIRST',false,$6,'ACTIVE',1,$4::jsonb)`, [id, alias, sourceId, policy === null ? null : JSON.stringify(policy), tenantId, buildState]);
    await assert.rejects(insert('bad-cross-category', 'bad-cross-category', 'binding-module', null), error =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === '23514' && 'message' in error && String(error.message).includes('source must be active'));
    await assert.rejects(insert('bad-pool-range', 'bad-pool-range', null, { maxPoolSize: 2, minIdle: 3 }), error =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    await assert.rejects(insert('bad-secret-field', 'bad-secret-field', null, { secretRef: 'must-not-persist' }), error =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    await assert.rejects(insert('bad-build-state', 'bad-build-state', null, null, 'binding-target', 2_147_483_648), error =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === '22003');
    await assert.rejects(insert('bad-tenant', 'bad-tenant', null, null, 'missing-tenant'), error =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === '23503');
    await fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE',version=version+1 WHERE category='MODULE' AND id='binding-module'");
    await assert.rejects(insert('bad-module-state', 'bad-module-state', null, null), error =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    await fixture.pool.query("UPDATE foundation.registry_node SET state='ACTIVE',version=version+1 WHERE category='MODULE' AND id='binding-module'");
    await fixture.pool.query("UPDATE foundation.registry_node SET state='INACTIVE',version=version+1 WHERE category='DATASOURCE' AND id='binding-source'");
    await assert.rejects(insert('bad-source-state', 'bad-source-state', 'binding-source', null), error =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    const state = await fixture.pool.query<{ binding_count: number; reference_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.datasource_binding) binding_count,
      (SELECT count(*)::int FROM foundation.registry_reference WHERE reference_type LIKE 'datasource-binding-%') reference_count`);
    assert.deepEqual(state.rows[0], { binding_count: 0, reference_count: 0 });
  } finally { await fixture.close(); }
});

async function authorize(pool: Pool) {
  const identity = new PgSessionIdentityAdapter(pool);
  await identity.registerSubject('binding-admin');
  const token = await identity.issueSession('binding-admin', 60_000);
  const actor = { ...await identity.verify(token), selectedTenantId: 'forged-selection' };
  await pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('binding-admin-grant','binding-admin','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)");
  return actor;
}

async function seedTenantAndRegistry(pool: Pool) {
  await pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('binding-target',NULL,'target','ACTIVE','READY','SHARED',1)");
  await pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('binding-target','binding-target',0)");
  await pool.query(`INSERT INTO foundation.registry_node(category,id,parent_id,node_type,name,order_key,state,version,code,service_name)
    VALUES('MODULE','binding-module',NULL,NULL,'module','module','ACTIVE',1,'binding-module-code','binding-service')`);
  await pool.query(`INSERT INTO foundation.registry_node(category,id,parent_id,node_type,name,order_key,state,version,adapter_type,pool_policy,secret_configured)
    VALUES('DATASOURCE','binding-source',NULL,'SOURCE','source','source','ACTIVE',1,'postgres','{"maxPoolSize":10,"minIdle":1}',true)`);
}

async function seedRouteTopology(pool: Pool) {
  await pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES
    ('binding-target',NULL,'target','ACTIVE','READY','SHARED',1),
    ('binding-other',NULL,'other','ACTIVE','READY','SHARED',1),
    ('binding-outsider',NULL,'outsider','ACTIVE','READY','SHARED',1)`);
  await pool.query(`INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES
    ('binding-target','binding-target',0),('binding-other','binding-other',0),('binding-outsider','binding-outsider',0)`);
  await pool.query(`INSERT INTO foundation.registry_node(category,id,parent_id,node_type,name,order_key,state,version,code,service_name) VALUES
    ('MODULE','binding-module',NULL,NULL,'module','module','ACTIVE',1,'binding-module-code','binding-service'),
    ('MODULE','binding-module-alt',NULL,NULL,'module alt','module-alt','ACTIVE',1,'binding-module-alt-code','binding-service-alt'),
    ('MODULE','binding-module-third',NULL,NULL,'module third','module-third','ACTIVE',1,'binding-module-third-code','binding-service-third')`);
  await pool.query(`INSERT INTO foundation.registry_node(category,id,parent_id,node_type,name,order_key,state,version,adapter_type,pool_policy,secret_configured) VALUES
    ('DATASOURCE','binding-source',NULL,'SOURCE','source','source','ACTIVE',1,'postgres','{"maxPoolSize":10,"minIdle":1}',true),
    ('DATASOURCE','binding-source-alt',NULL,'SOURCE','source alt','source-alt','ACTIVE',1,'postgres','{"maxPoolSize":20,"minIdle":4}',false)`);
}
