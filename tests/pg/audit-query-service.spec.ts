import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createTenantAuditApiHandlers, PgSessionIdentityAdapter, PgTenantAuditQueryService } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('audit query index is replaced online without interrupting inserts',async()=>{
  const legacy=await createPgFixture('036z-audit-query-index-build.sql');
  try{
    const transactional=readFileSync('packages/tenant-postgres/migrations/036-audit-query-index.sql','utf8');
    assert.doesNotMatch(transactional,/CREATE INDEX audit_aggregate_occurred_event\s/,
      'the transactional migration must not block appends while building an audit index');
    const build=readFileSync('packages/tenant-postgres/migrations/036z-audit-query-index-build.sql','utf8');
    const drop=readFileSync('packages/tenant-postgres/migrations/036z-audit-query-index-drop.sql','utf8');
    const rename=readFileSync('packages/tenant-postgres/migrations/036z-audit-query-index-rename.sql','utf8');
    assert.match(build,/CREATE INDEX CONCURRENTLY audit_aggregate_occurred_event_v2/);
    assert.doesNotMatch(build,/^\s*(BEGIN|COMMIT)\s*;/m);
    assert.match(drop,/DROP INDEX CONCURRENTLY IF EXISTS foundation\.audit_aggregate_occurred_event/);
    assert.match(rename,/ALTER INDEX foundation\.audit_aggregate_occurred_event_v2 RENAME TO audit_aggregate_occurred_event/);

    // 模拟已完成旧版036迁移的数据库，保留历史审计行进行在线替换。
    for(let index=0;index<10;index++){
      const eventId=randomUUID();
      await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
        VALUES($1,$2,1,'audit-index-test','tenant.archived',$1,clock_timestamp())`,[eventId,`tenant:${index}`]);
    }
    await legacy.pool.query('CREATE INDEX audit_aggregate_occurred_event ON foundation.audit(aggregate_id,occurred_at DESC,event_id DESC)');
    await legacy.pool.query(build);
    const both=await legacy.pool.query<{name:string;valid:boolean}>(`SELECT i.relname AS name,x.indisvalid AS valid
      FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid='foundation.audit'::regclass
      AND i.relname IN ('audit_aggregate_occurred_event','audit_aggregate_occurred_event_v2') ORDER BY i.relname`);
    assert.deepEqual(both.rows,[{name:'audit_aggregate_occurred_event',valid:true},{name:'audit_aggregate_occurred_event_v2',valid:true}]);
    await legacy.pool.query(drop);
    await legacy.pool.query(rename);
    const final=await legacy.pool.query<{name:string;valid:boolean;definition:string}>(`SELECT i.relname AS name,x.indisvalid AS valid,
      pg_get_indexdef(i.oid) AS definition FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
      WHERE x.indrelid='foundation.audit'::regclass AND i.relname='audit_aggregate_occurred_event'`);
    assert.equal(final.rows[0]?.valid,true);
    assert.match(final.rows[0]?.definition??'',/aggregate_id, occurred_at DESC, event_id DESC/);
    assert.equal((await legacy.pool.query('SELECT count(*)::int AS count FROM foundation.audit')).rows[0]?.count,10);
  }finally{await legacy.close();}
});

async function authorizedAuditReader(tenantId: string,pool=fixture.pool) {
  const suffix = randomUUID().replaceAll('-','');
  const subjectId = `audit-reader-${suffix}`;
  const identity = new PgSessionIdentityAdapter(pool);
  await identity.registerSubject(subjectId);
  await pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'audit tenant','ACTIVE','READY','SHARED',1)`,[tenantId]);
  await pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:audit:read'],false,'ACTIVE',1)`,[`audit-admin-${suffix}`,subjectId,tenantId]);
  const credential = await identity.issueSession(subjectId,60_000);
  const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} }).create(credential,tenantId);
  return { actor,reader:new PgTenantAuditQueryService(pool) };
}

async function insertAudit(eventId: string, tenantId: string, action: string, occurredAt: string, secret: string) {
  const aggregateId = `tenant:${tenantId}`;
  await fixture.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
    VALUES($1,$2,1,'audit-actor',$3,$4,$5)`,[eventId,aggregateId,action,secret,occurredAt]);
  await fixture.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
    VALUES($1,$2,1,$3,$4::jsonb,$5)`,[eventId,aggregateId,action,JSON.stringify({ tenantId,password:secret }),occurredAt]);
}

async function insertForgedMembershipAudit(eventId: string, tenantId: string, occurredAt: string) {
  const aggregateId = `membership:${tenantId}:not-a-member`;
  await fixture.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
    VALUES($1,$2,1,'audit-actor','member.add',$1,$3)`,[eventId,aggregateId,occurredAt]);
  await fixture.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
    VALUES($1,$2,1,'member.add',$3::jsonb,$4)`,
  [eventId,aggregateId,JSON.stringify({ tenantId }),occurredAt]);
}

async function insertAuditWithoutOutbox(eventId: string, tenantId: string, action: string, occurredAt: string) {
  await fixture.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
    VALUES($1,$2,1,'audit-actor',$3,$1,$4)`,[eventId,`tenant:${tenantId}`,action,occurredAt]);
}

async function insertAggregateAudit(eventId: string, aggregateId: string, action: string) {
  await fixture.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
    VALUES($1,$2,1,'audit-actor',$3,$1,'2026-11-20T00:00:00.000Z')`,[eventId,aggregateId,action]);
}

test('audit reader enforces tenant scope, action/time filters, and stable bounded keyset pages', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `audit-tenant-${suffix}`;
  const otherTenantId = `audit-other-${suffix}`;
  const { actor,reader } = await authorizedAuditReader(tenantId);
  await insertAudit(`audit-${suffix}-a`,tenantId,'tenant.archived','2026-11-20T00:00:00.000Z','secret-a');
  await insertAudit(`audit-${suffix}-b`,tenantId,'tenant.restored','2026-11-20T00:00:01.000Z','secret-b');
  await insertAuditWithoutOutbox(`audit-${suffix}-audit-only`,tenantId,'tenant.audit-only','2026-11-18T00:00:00.000Z');
  await insertAudit(`audit-${suffix}-x`,otherTenantId,'tenant.archived','2026-11-20T00:00:02.000Z','secret-x');
  await insertForgedMembershipAudit(`audit-${suffix}-forged`,tenantId,'2026-11-20T00:00:03.000Z');

  const unfiltered = await reader.list(actor,{ tenantId });
  assert.equal(unfiltered.items.some(item => item.eventId === `audit-${suffix}-forged`),false,
    'membership-shaped aggregate IDs and outbox tenant payloads do not establish tenant ownership');

  const first = await reader.list(actor,{ tenantId,from:'2026-11-19T00:00:00.000Z',limit:1 });
  assert.equal(first.items.length,1);
  assert.equal(first.items[0]?.eventId,`audit-${suffix}-b`);
  assert.ok(first.nextCursor);
  const second = await reader.list(actor,{ tenantId,cursor:first.nextCursor,limit:1 });
  assert.equal(second.items[0]?.eventId,`audit-${suffix}-a`);
  assert.ok(second.nextCursor, 'the added audit-only event is the third eligible row and must yield another page');
  const filtered = await reader.list(actor,{ tenantId,action:'tenant.restored',eventType:'tenant.restored',from:'2026-11-19T00:00:00.000Z',limit:1 });
  assert.deepEqual(filtered.items.map(item => [item.eventId,item.eventType]),[[`audit-${suffix}-b`,'tenant.restored']]);
  const auditOnly = await reader.list(actor,{ tenantId,eventType:'tenant.audit-only' });
  assert.deepEqual(auditOnly.items.map(item => [item.eventId,item.eventType]),[[`audit-${suffix}-audit-only`,'tenant.audit-only']]);
  assert.equal(JSON.stringify(first).includes('secret-'),false);
  assert.equal(JSON.stringify(first).includes('requestId'),false);

  const apiPage = await createTenantAuditApiHandlers(reader).get_api_v1_tenants_tenantId_audit({
    operationId: 'get_api_v1_tenants_tenantId_audit', actor, requestId: 'audit-api-request',
    path: { tenantId }, query: { limit: 1, action: 'tenant.restored', eventType: 'tenant.restored', from: '2026-11-19T00:00:00.000Z', to: '2026-11-21T00:00:00.000Z' },
  });
  assert.equal(apiPage.status,200);
  const body = apiPage.body as { items: readonly Record<string, unknown>[]; nextCursor: string | null; requestId: string };
  assert.equal(body.requestId,'audit-api-request');
  assert.equal(body.items.length,1);
  assert.equal(body.items[0]?.action,'tenant.restored');
  assert.equal(body.items[0]?.targetId,`tenant:${tenantId}`);
  assert.equal('aggregateId' in body.items[0]!,false);
  assert.equal('eventType' in body.items[0]!,false);
});

test('audit reader rejects malformed event identifiers before producing a page cursor', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `audit-invalid-${suffix}`;
  const { actor,reader } = await authorizedAuditReader(tenantId);
  await fixture.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
    VALUES($1,$2,1,'audit-actor','tenant.changed',$1,clock_timestamp())`, [`bad event ${suffix}`,`tenant:${tenantId}`]);
  await assert.rejects(reader.list(actor,{tenantId,limit:1}), { code:'CONFLICT' });
});

test('audit reader rejects missing permission and out-of-range page sizes', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `audit-tenant-${suffix}`;
  const { actor,reader } = await authorizedAuditReader(tenantId);
  await assert.rejects(reader.list(actor,{ tenantId,limit:101 }),/INVALID_INPUT/);
  const other = `audit-denied-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'denied tenant','ACTIVE','READY','SHARED',1)`,[other]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[other]);
  await assert.rejects(reader.list(actor,{ tenantId:other }),/FORBIDDEN/);
});

test('audit reader rejects invalid identity revalidation options at construction', () => {
  assert.throws(() => new PgTenantAuditQueryService(fixture.pool,{ identityRevalidator:'invalid' as never }),/INVALID_INPUT/);
  assert.throws(() => new PgTenantAuditQueryService(fixture.pool,null as never),/INVALID_INPUT/);
});

test('audit reader includes config and datasource aggregate events only for their owning tenant', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `audit-owner-${suffix}`;
  const otherTenantId = `audit-unrelated-${suffix}`;
  const { actor,reader } = await authorizedAuditReader(tenantId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'unrelated audit tenant','ACTIVE','READY','SHARED',1)`,[otherTenantId]);
  await fixture.pool.query(`INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version)
    VALUES($1,'TENANT',$2,1),($3,'TENANT',$4,1)`,[`TENANT:${tenantId}`,tenantId,`TENANT:${otherTenantId}`,otherTenantId]);
  const moduleId = `audit-module-${suffix}`;
  const sourceId = `audit-source-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
    VALUES('MODULE',$1,NULL,'Audit module','a','ACTIVE',1,NULL,NULL),
      ('DATASOURCE',$2,'SOURCE','Audit datasource','a','ACTIVE',1,'postgres',false)`,[moduleId,sourceId]);
  const ownedBindingId = `audit-binding-${suffix}`;
  const unrelatedBindingId = `audit-other-binding-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
    VALUES($1,$2,$3,'owned',$4,'TENANT_FIRST',false,'ACTIVE',1),($5,$6,$3,'unrelated',$4,'TENANT_FIRST',false,'ACTIVE',1)`,
  [ownedBindingId,tenantId,moduleId,sourceId,unrelatedBindingId,otherTenantId]);

  const ownedEvents = [`audit-${suffix}-config`,`audit-${suffix}-binding`];
  const unrelatedEvents = [`audit-${suffix}-other-config`,`audit-${suffix}-other-binding`];
  await insertAggregateAudit(ownedEvents[0]!,`config:tenant:${tenantId}`,'config.node.create');
  await insertAggregateAudit(ownedEvents[1]!,`datasource-binding:${ownedBindingId}`,'datasource-binding.create');
  await insertAggregateAudit(unrelatedEvents[0]!,`config:tenant:${otherTenantId}`,'config.node.create');
  await insertAggregateAudit(unrelatedEvents[1]!,`datasource-binding:${unrelatedBindingId}`,'datasource-binding.create');

  const page = await reader.list(actor,{ tenantId,limit:10 });
  assert.deepEqual(page.items.map(item => item.eventId).sort(),ownedEvents.sort());
});

test('audit reader keeps tenant-owned config and binding history after purge removes their current rows', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `audit-purged-${suffix}`;
  const { actor,reader } = await authorizedAuditReader(tenantId);
  const moduleId = `audit-purged-module-${suffix}`;
  const sourceId = `audit-purged-source-${suffix}`;
  const bindingId = `audit-purged-binding-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES($1,'TENANT',$2,1)`,
    [`TENANT:${tenantId}`,tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,code,service_name,adapter_type,secret_configured)
    VALUES('MODULE',$1,NULL,'Audit module','a','ACTIVE',1,$1,$1,NULL,NULL),
      ('DATASOURCE',$2,'SOURCE','Audit datasource','a','ACTIVE',1,NULL,NULL,'postgres',false)`,[moduleId,sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
    VALUES($1,$2,$3,'primary',$4,'TENANT_FIRST',false,'ACTIVE',1)`,[bindingId,tenantId,moduleId,sourceId]);
  const events = [`audit-${suffix}-config-before-purge`,`audit-${suffix}-binding-before-purge`];
  await insertAggregateAudit(events[0]!,`config:tenant:${tenantId}`,'config.node.create');
  await insertAggregateAudit(events[1]!,`datasource-binding:${bindingId}`,'datasource-binding.create');
  assert.deepEqual((await reader.list(actor,{tenantId})).items.map(item=>item.eventId).sort(),events.sort());

  // Mirrors the purge finalizer's current-row cleanup; audit/outbox remain retained.
  await fixture.pool.query('DELETE FROM foundation.datasource_binding WHERE tenant_id=$1',[tenantId]);
  await fixture.pool.query("DELETE FROM foundation.config_scope WHERE tenant_id=$1 AND scope_type='TENANT'",[tenantId]);
  assert.deepEqual((await reader.list(actor,{tenantId})).items.map(item=>item.eventId).sort(),events.sort());
});

test('audit tenant-scope migration backfills history and captures new rows before purge cleanup', async () => {
  const legacy=await createPgFixture('064-audit-tenant-scope.sql');
  try {
    const suffix=randomUUID().replaceAll('-','');
    const tenantId=`audit-backfill-${suffix}`;
    const {actor}=await authorizedAuditReader(tenantId,legacy.pool);
    const moduleId=`audit-backfill-module-${suffix}`;
    const sourceId=`audit-backfill-source-${suffix}`;
    const bindingId=`audit-backfill-binding-${suffix}`;
    await legacy.pool.query(`INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES($1,'TENANT',$2,1)`,
      [`TENANT:${tenantId}`,tenantId]);
    await legacy.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,code,service_name,adapter_type,secret_configured)
      VALUES('MODULE',$1,NULL,'Audit module','a','ACTIVE',1,$1,$1,NULL,NULL),
        ('DATASOURCE',$2,'SOURCE','Audit datasource','a','ACTIVE',1,NULL,NULL,'postgres',false)`,[moduleId,sourceId]);
    await legacy.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
      VALUES($1,$2,$3,'primary',$4,'TENANT_FIRST',false,'ACTIVE',1)`,[bindingId,tenantId,moduleId,sourceId]);
    const before=`audit-${suffix}-binding-before-migration`;
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,'audit-actor','datasource-binding.create',$1,clock_timestamp())`,[before,`datasource-binding:${bindingId}`]);

    await legacy.pool.query(readFileSync('packages/tenant-postgres/migrations/064-audit-tenant-scope.sql','utf8'));
    const after=`audit-${suffix}-binding-after-migration`;
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,2,'audit-actor','datasource-binding.update',$1,clock_timestamp())`,[after,`datasource-binding:${bindingId}`]);
    await legacy.pool.query('DELETE FROM foundation.datasource_binding WHERE tenant_id=$1',[tenantId]);
    await legacy.pool.query("DELETE FROM foundation.config_scope WHERE tenant_id=$1 AND scope_type='TENANT'",[tenantId]);

    const page=await new PgTenantAuditQueryService(legacy.pool).list(actor,{tenantId});
    assert.deepEqual(page.items.map(item=>item.eventId).sort(),[before,after].sort());
  } finally { await legacy.close(); }
});

test('audit scope outbox recovery accepts only known tenant aggregate families and repairs legacy false scopes', async () => {
  const legacy = await createPgFixture('069-isolation-migration-transition-guard.sql');
  try {
    const suffix = randomUUID().replaceAll('-', '');
    const tenantId = `audit-scope-guard-${suffix}`;
    const otherTenantId = `audit-scope-other-${suffix}`;
    await legacy.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES($1,'audit scope guard','ACTIVE','READY','SHARED',1),($2,'audit scope other','ACTIVE','READY','SHARED',1)`, [tenantId,otherTenantId]);
    const forgedEvent = `audit-scope-forged-${suffix}`;
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,'audit-actor','member.add',$1,clock_timestamp())`, [forgedEvent, `membership:${tenantId}:nonexistent`]);
    await legacy.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
      VALUES($1,$2,1,'member.add',$3::jsonb,clock_timestamp())`,
    [forgedEvent, `membership:${tenantId}:nonexistent`, JSON.stringify({ tenantId })]);
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [forgedEvent, tenantId])).rowCount, 0, 'fresh installs do not infer membership scope from an arbitrary payload');
    // Model the invalid edge written by a database that already ran the former generic fallback.
    await legacy.pool.query('INSERT INTO foundation.audit_tenant_scope(tenant_id,event_id) VALUES($1,$2)', [tenantId, forgedEvent]);

    const moduleId = `audit-scope-module-${suffix}`;
    const sourceId = `audit-scope-source-${suffix}`;
    const bindingId = `audit-scope-binding-${suffix}`;
    const retainedBindingId = `audit-scope-retained-binding-${suffix}`;
    await legacy.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,code,service_name,adapter_type,secret_configured)
      VALUES('MODULE',$1,NULL,'scope module','a','ACTIVE',1,$1,$1,NULL,NULL),
        ('DATASOURCE',$2,'SOURCE','scope datasource','a','ACTIVE',1,NULL,NULL,'postgres',false)`,[moduleId,sourceId]);
    await legacy.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
      VALUES($1,$2,$3,'primary',$4,'TENANT_FIRST',false,'ACTIVE',1),
        ($5,$2,$3,'retained',$4,'TENANT_FIRST',false,'ACTIVE',1)`,[bindingId,tenantId,moduleId,sourceId,retainedBindingId]);
    const mismatchedPayloadEvent = `audit-scope-mismatch-${suffix}`;
    const mismatchedBindingAggregate = `datasource-binding:${bindingId}`;
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,'audit-actor','module-route.binding.updated',$1,clock_timestamp())`,[mismatchedPayloadEvent,mismatchedBindingAggregate]);
    await legacy.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
      VALUES($1,$2,1,'module-route.binding.updated',$3::jsonb,clock_timestamp())`,
      [mismatchedPayloadEvent,mismatchedBindingAggregate,JSON.stringify({ tenantId: otherTenantId,bindingId,moduleId,alias:'primary' })]);
    const retainedBindingEvent = `audit-scope-retained-binding-${suffix}`;
    const retainedBindingAggregate = `datasource-binding:${retainedBindingId}`;
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,'audit-actor','module-route.binding.created',$1,clock_timestamp())`,[retainedBindingEvent,retainedBindingAggregate]);
    await legacy.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
      VALUES($1,$2,1,'module-route.binding.created',$3::jsonb,clock_timestamp())`,
      [retainedBindingEvent,retainedBindingAggregate,JSON.stringify({ tenantId,bindingId:retainedBindingId,moduleId,alias:'retained' })]);

    const systemCode = `audit-system-${suffix}`;
    const mappingId = `audit-mapping-${suffix}`;
    const retainedSystemCode = `audit-retained-system-${suffix}`;
    const retainedMappingId = `audit-retained-mapping-${suffix}`;
    await legacy.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version)
      VALUES($1,$2,$3,'external-a','ACTIVE',1),($4,$2,$5,'external-b','ACTIVE',1)`,
      [mappingId,tenantId,systemCode,retainedMappingId,retainedSystemCode]);
    const mismatchedMappingEvent = `audit-scope-mapping-${suffix}`;
    const mappingAggregate = `third-mapping:${tenantId}:${systemCode}`;
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,'audit-actor','third-mapping.update',$1,clock_timestamp())`,[mismatchedMappingEvent,mappingAggregate]);
    await legacy.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
      VALUES($1,$2,1,'third-mapping.update',$3::jsonb,clock_timestamp())`,
      [mismatchedMappingEvent,mappingAggregate,JSON.stringify({ tenantId: otherTenantId,mappingId,systemCode })]);
    const retainedMappingEvent = `audit-scope-retained-mapping-${suffix}`;
    const retainedMappingAggregate = `third-mapping:${tenantId}:${retainedSystemCode}`;
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,'audit-actor','third-mapping.create',$1,clock_timestamp())`,[retainedMappingEvent,retainedMappingAggregate]);
    await legacy.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
      VALUES($1,$2,1,'third-mapping.create',$3::jsonb,clock_timestamp())`,
      [retainedMappingEvent,retainedMappingAggregate,JSON.stringify({ tenantId,mappingId:retainedMappingId,systemCode:retainedSystemCode })]);
    await legacy.pool.query('DELETE FROM foundation.datasource_binding WHERE id=$1',[retainedBindingId]);
    await legacy.pool.query('DELETE FROM foundation.third_party_tenant_mapping WHERE id=$1',[retainedMappingId]);

    await legacy.pool.query(readFileSync('packages/tenant-postgres/migrations/070-audit-tenant-scope-outbox-family-guard.sql', 'utf8'));
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [forgedEvent, tenantId])).rowCount, 0, 'the forward migration removes the unsupported legacy scope');
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [mismatchedPayloadEvent, otherTenantId])).rowCount, 0, 'an outbox payload cannot move an existing binding event into another tenant scope');
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [mismatchedPayloadEvent, tenantId])).rowCount, 1, 'the persisted binding owner remains the audit scope');
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [mismatchedMappingEvent, otherTenantId])).rowCount, 0, 'an outbox payload cannot move an existing third-party mapping event into another tenant scope');
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [mismatchedMappingEvent, tenantId])).rowCount, 1, 'the persisted third-party mapping owner remains the audit scope');
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [retainedBindingEvent, tenantId])).rowCount, 1, 'a valid binding scope captured before deletion survives migration cleanup');
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [retainedMappingEvent, tenantId])).rowCount, 1, 'a valid mapping scope captured before deletion survives migration cleanup');

    const bindingEvent = `audit-scope-binding-${suffix}`;
    const bindingAggregate = mismatchedBindingAggregate;
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,'audit-actor','module-route.binding.created',$1,clock_timestamp())`, [bindingEvent, bindingAggregate]);
    await legacy.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
      VALUES($1,$2,1,'module-route.binding.created',$3::jsonb,clock_timestamp())`,
    [bindingEvent, bindingAggregate, JSON.stringify({ tenantId, bindingId,moduleId,alias:'primary' })]);
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [bindingEvent, tenantId])).rowCount, 1, 'a live binding row establishes its persisted tenant scope');
    await legacy.pool.query('DELETE FROM foundation.datasource_binding WHERE id=$1',[bindingId]);
    assert.equal((await legacy.pool.query('SELECT 1 FROM foundation.audit_tenant_scope WHERE event_id=$1 AND tenant_id=$2',
      [bindingEvent, tenantId])).rowCount, 1, 'scope already captured from the live binding survives later purge cleanup');
  } finally { await legacy.close(); }
});
