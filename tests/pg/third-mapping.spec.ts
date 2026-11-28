import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { TenantError } from '@ts-foundation/tenant-core';
import { createTenantThirdMappingApiHandlers } from '../../packages/tenant-postgres/src/tenant-api-handlers.js';
import { PgSessionIdentityAdapter } from '../../packages/tenant-postgres/src/identity-adapter.js';
import { PgThirdMappingService } from '../../packages/tenant-postgres/src/third-mapping-service.js';
import { createPgFixture } from './fixture.js';

test('third-mapping DELETE rejects If-Match values beyond PostgreSQL integer range before service calls', async () => {
  const handlers = createTenantThirdMappingApiHandlers({ disableById: async () => assert.fail('invalid version must be rejected first') } as never);
  await assert.rejects(handlers.delete_api_v1_tenants_tenantId_third_party_mappings_recordId_({
    operationId:'delete_api_v1_tenants_tenantId_third_party_mappings_recordId_',actor:null as never,requestId:'version-overflow',
    path:{tenantId:'tenant',recordId:'mapping'},query:{},headers:{'If-Match':'"2147483648"'},
  } as never), /INVALID_INPUT/);
});

test('third-mapping secret-presence trigger is installed before the data backfill', () => {
  const migration = readFileSync('packages/tenant-postgres/migrations/040-third-mapping-description.sql','utf8');
  const trigger = migration.indexOf('CREATE TRIGGER third_mapping_secret_presence');
  const backfill = migration.lastIndexOf('UPDATE foundation.third_party_tenant_mapping m SET secret_configured');
  assert.ok(trigger >= 0 && backfill > trigger,
    'the trigger must be active before backfill so concurrent binding changes are either observed or synchronized');
  const repair = readFileSync('packages/tenant-postgres/migrations/060-third-mapping-secret-presence-repair.sql','utf8');
  const repairTrigger = repair.indexOf('CREATE TRIGGER third_mapping_secret_presence');
  const repairBackfill = repair.lastIndexOf('UPDATE foundation.third_party_tenant_mapping m SET secret_configured');
  assert.ok(repairTrigger >= 0 && repairBackfill > repairTrigger,
    'the forward repair must reinstall the trigger before its consistency backfill');
});

test('forward repair migration backfills secret state after installing the trigger', async () => {
  const fixture = await createPgFixture('060-third-mapping-secret-presence-repair.sql');
  try {
    const suffix = randomUUID().replaceAll('-', '');
    const tenantId = `mapping-repair-${suffix}`;
    const mappingId = `mapping-repair-${suffix}`;
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'repair','ACTIVE','READY','SHARED',1)",[tenantId]);
    await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
    await fixture.pool.query("INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES($1,$2,'erp','external','ACTIVE',1)",[mappingId,tenantId]);
    await fixture.pool.query("INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING',$1,'runtime','secret-ref',1)",[mappingId]);
    await fixture.pool.query('UPDATE foundation.third_party_tenant_mapping SET secret_configured=false WHERE id=$1',[mappingId]);

    const repair = readFileSync('packages/tenant-postgres/migrations/060-third-mapping-secret-presence-repair.sql','utf8');
    await fixture.pool.query(repair);
    assert.equal((await fixture.pool.query('SELECT secret_configured FROM foundation.third_party_tenant_mapping WHERE id=$1',[mappingId])).rows[0]?.secret_configured,true);
    await fixture.pool.query("DELETE FROM foundation.secret_binding WHERE owner_kind='THIRD_PARTY_MAPPING' AND owner_id=$1 AND owner_slot='runtime'",[mappingId]);
    assert.equal((await fixture.pool.query('SELECT secret_configured FROM foundation.third_party_tenant_mapping WHERE id=$1',[mappingId])).rows[0]?.secret_configured,false);
  } finally { await fixture.close(); }
});

test('third-party mapping facade normalizes malformed constructor inputs', async () => {
  const fixture = await createPgFixture();
  try {
    assert.throws(() => new PgThirdMappingService(null as never, null as never), error => error instanceof TenantError && error.code === 'INVALID_INPUT');
    assert.throws(() => new PgThirdMappingService(fixture.pool, { clock: {} as never }), error => error instanceof TenantError && error.code === 'INVALID_INPUT');
  } finally { await fixture.close(); }
});

test('migration validates the ACTIVE external identity invariant for stored rows', async () => {
  const fixture = await createPgFixture();
  try {
    const result = await fixture.pool.query<{ convalidated: boolean }>(`SELECT convalidated FROM pg_constraint
      WHERE conrelid='foundation.third_party_tenant_mapping'::regclass
      AND conname='third_party_tenant_mapping_active_external_id_check'`);
    assert.deepEqual(result.rows, [{ convalidated: true }]);
  } finally { await fixture.close(); }
});

test('database rejects an ACTIVE third-party mapping without external identity', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping
      (id,tenant_id,system_code,state,version) VALUES ('invalid-mapping','mapping-target','erp','ACTIVE',1)`),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  } finally { await fixture.close(); }
});

async function authorize(pool: Pool) {
  const identity = new PgSessionIdentityAdapter(pool);
  await identity.registerSubject('third-map-admin');
  const token = await identity.issueSession('third-map-admin', 60_000);
  const actor = { ...await identity.verify(token), selectedTenantId: 'forged-selection' };
  await pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('third-map-admin-grant','third-map-admin','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)");
  return actor;
}

async function seedTenants(pool: Pool) {
  await pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES
    ('mapping-root',NULL,'root','ACTIVE','READY','SHARED',1),
    ('mapping-parent','mapping-root','parent','ACTIVE','READY','SHARED',1),
    ('mapping-target','mapping-parent','target','ACTIVE','READY','SHARED',1),
    ('mapping-other',NULL,'other','ACTIVE','READY','SHARED',1)`);
  await pool.query(`INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES
    ('mapping-root','mapping-root',0),('mapping-parent','mapping-parent',0),('mapping-target','mapping-target',0),('mapping-other','mapping-other',0),
    ('mapping-root','mapping-parent',1),('mapping-parent','mapping-target',1),('mapping-root','mapping-target',2)`);
}

test('third-party mapping metadata persists exact/effective reads, list isolation, versions and atomic events', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const root = await service.register(actor, { tenantId: 'mapping-root', systemCode: 'erp', externalTenantId: 'root-external' });
    const parent = await service.register(actor, { tenantId: 'mapping-parent', systemCode: 'erp', externalTenantId: 'parent-external',
      systemName: 'ERP', parameterName: 'tenant', externalTenantCode: 'parent-code', externalTenantName: 'Parent ERP', description: 'preserve metadata' });
    const own = await service.register(actor, { tenantId: 'mapping-target', systemCode: 'crm', externalTenantId: 'target-crm' });

    assert.equal((await service.getExact(actor, 'mapping-target', 'erp')), null);
    assert.equal((await service.resolveEffective(actor, 'mapping-target', 'erp'))?.sourceTenantId, 'mapping-parent');
    assert.deepEqual((await service.list(actor, 'mapping-target')).map(row => row.systemCode), ['crm']);
    const changed = await service.update(actor, { tenantId: 'mapping-parent', systemCode: 'erp', externalTenantName: 'updated', expectedVersion: parent.version });
    assert.equal(changed.version, parent.version + 1);
    assert.deepEqual([changed.externalTenantId, changed.systemName, changed.parameterName, changed.externalTenantCode, changed.description],
      ['parent-external', 'ERP', 'tenant', 'parent-code', 'preserve metadata']);
    const persistedParent = await service.getExact(actor, 'mapping-parent', 'erp');
    assert.deepEqual([persistedParent?.mapping.externalTenantId, persistedParent?.mapping.systemName, persistedParent?.mapping.parameterName,
      persistedParent?.mapping.externalTenantCode, persistedParent?.mapping.description], ['parent-external', 'ERP', 'tenant', 'parent-code', 'preserve metadata']);
    await assert.rejects(service.update(actor, { tenantId: 'mapping-parent', systemCode: 'erp', expectedVersion: parent.version }), /VERSION_CONFLICT/);
    const disabled = await service.disable(actor, { tenantId: 'mapping-parent', systemCode: 'erp', expectedVersion: changed.version });
    assert.equal(disabled.state, 'INACTIVE');
    assert.equal((await service.resolveEffective(actor, 'mapping-target', 'erp'))?.sourceTenantId, 'mapping-root');
    await assert.rejects(service.register(actor, { tenantId: 'mapping-root', systemCode: 'erp', externalTenantId: 'root-external' }), /INVALID_TREE/);
    assert.equal(root.version, 1);
    assert.equal(own.version, 1);

    const events = await fixture.pool.query<{ audit_count: number; outbox_count: number; secret_column_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='third-mapping:mapping-parent:erp') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='third-mapping:mapping-parent:erp') outbox_count,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='foundation' AND table_name='third_party_tenant_mapping' AND column_name IN ('secret','secret_ref','secret_hash','password')) secret_column_count`);
    assert.deepEqual(events.rows[0], { audit_count: 3, outbox_count: 3, secret_column_count: 0 });
    const pairs = await fixture.pool.query<{ same: boolean }>(`SELECT bool_and(a.event_id=o.event_id AND a.aggregate_version=o.aggregate_version) same
      FROM foundation.audit a JOIN foundation.outbox o USING(event_id) WHERE a.aggregate_id='third-mapping:mapping-parent:erp'`);
    assert.equal(pairs.rows[0]?.same, true);
  } finally { await fixture.close(); }
});

test('effective mapping pages use stable Unicode scalar ordering across cursors', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const privateUse = '\uE000';
    const supplementary = '\u{10000}';
    await service.register(actor, { tenantId: 'mapping-target', systemCode: supplementary, externalTenantId: 'supplementary' });
    await service.register(actor, { tenantId: 'mapping-target', systemCode: privateUse, externalTenantId: 'private-use' });

    const first = await service.listEffectivePage(actor, 'mapping-target', 1);
    assert.deepEqual(first.items.map(row => row.mapping.systemCode), [privateUse]);
    assert.ok(first.nextCursor);
    const second = await service.listEffectivePage(actor, 'mapping-target', 1, first.nextCursor!);
    assert.deepEqual(second.items.map(row => row.mapping.systemCode), [supplementary]);
    assert.equal(second.nextCursor, null);
  } finally { await fixture.close(); }
});

test('effective mapping pagination keeps every lineage candidate for one system code on the same page', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    await service.register(actor, { tenantId: 'mapping-parent', systemCode: 'alpha', externalTenantId: 'parent-alpha' });
    await service.register(actor, { tenantId: 'mapping-target', systemCode: 'alpha', externalTenantId: 'target-alpha' });
    await service.register(actor, { tenantId: 'mapping-parent', systemCode: 'beta', externalTenantId: 'parent-beta' });

    const first = await service.listEffectivePage(actor, 'mapping-target', 1);
    assert.deepEqual(first.items.map(item => [item.mapping.systemCode, item.sourceTenantId]), [['alpha', 'mapping-target']]);
    assert.ok(first.nextCursor);
    const second = await service.listEffectivePage(actor, 'mapping-target', 1, first.nextCursor!);
    assert.deepEqual(second.items.map(item => [item.mapping.systemCode, item.sourceTenantId]), [['beta', 'mapping-parent']]);
    assert.equal(second.nextCursor, null);
  } finally { await fixture.close(); }
});

test('third-party mapping API returns bounded keyset pages and contract DTOs', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    await service.register(actor, { tenantId: 'mapping-target', systemCode: 'gamma', systemName: 'Gamma', externalTenantId: 'external-gamma' });
    await service.register(actor, { tenantId: 'mapping-target', systemCode: 'alpha', externalTenantCode: 'A-1', externalTenantId: 'external-alpha' });
    await service.register(actor, { tenantId: 'mapping-target', systemCode: 'beta', externalTenantId: 'external-beta' });
    const handlers = createTenantThirdMappingApiHandlers(service);

    const first = await handlers.get_api_v1_tenants_tenantId_third_party_mappings({
      operationId: 'get_api_v1_tenants_tenantId_third_party_mappings', actor, requestId: 'mapping-api-page-1',
      path: { tenantId: 'mapping-target' }, query: { limit: 2 },
    });
    const firstBody = first.body as { items: readonly Record<string, unknown>[]; nextCursor: string | null; requestId: string };
    assert.equal(first.status, 200);
    assert.equal(firstBody.requestId, 'mapping-api-page-1');
    assert.deepEqual(firstBody.items.map(item => item.systemCode), ['alpha', 'beta']);
    assert.equal(firstBody.items[0]?.externalTenantCode, 'A-1');
    assert.equal('tenantId' in firstBody.items[0]!, false);
    assert.ok(firstBody.nextCursor);

    const second = await handlers.get_api_v1_tenants_tenantId_third_party_mappings({
      operationId: 'get_api_v1_tenants_tenantId_third_party_mappings', actor, requestId: 'mapping-api-page-2',
      path: { tenantId: 'mapping-target' }, query: { limit: 2, cursor: firstBody.nextCursor! },
    });
    const secondBody = second.body as { items: readonly Record<string, unknown>[]; nextCursor: string | null; requestId: string };
    assert.deepEqual(secondBody.items.map(item => item.systemCode), ['gamma']);
    assert.equal(secondBody.nextCursor, null);
    assert.equal(secondBody.requestId, 'mapping-api-page-2');
    await assert.rejects(service.listPage(actor, 'mapping-other', 2, firstBody.nextCursor!), /INVALID_INPUT/);
  } finally { await fixture.close(); }
});

test('third-party mapping POST and PATCH bind record id, secret reference, description, version, and requestId', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const handlers = createTenantThirdMappingApiHandlers(service);
    const created = await handlers.post_api_v1_tenants_tenantId_third_party_mappings({
      operationId:'post_api_v1_tenants_tenantId_third_party_mappings',actor,requestId:'mapping-create-request',
      path:{tenantId:'mapping-target'},query:{},headers:{'Idempotency-Key':'mapping-create-key'},
      body:{systemCode:'erp',externalTenantId:'external-erp',description:'ERP connection',secretRef:'opaque-mapping-secret-v1'},
    });
    const original = created.body as {id:string;version:number;systemCode:string;description:string;secretConfigured:boolean};
    assert.equal(created.status,201);
    assert.deepEqual({version:original.version,systemCode:original.systemCode,description:original.description,secretConfigured:original.secretConfigured},
      {version:2,systemCode:'erp',description:'ERP connection',secretConfigured:true});
    assert.equal('secretRef' in (created.body as object),false);
    const insertedBinding = await fixture.pool.query<{secret_ref:string;owner_version:number}>(
      "SELECT secret_ref,owner_version::int AS owner_version FROM foundation.secret_binding WHERE owner_kind='THIRD_PARTY_MAPPING' AND owner_id=$1 AND owner_slot='runtime'",
      [original.id]);
    assert.deepEqual(insertedBinding.rows,[{secret_ref:'opaque-mapping-secret-v1',owner_version:2}]);
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='third-mapping.create'")).rows[0]?.request_id,
      'mapping-create-request');
    const replay = await handlers.post_api_v1_tenants_tenantId_third_party_mappings({
      operationId:'post_api_v1_tenants_tenantId_third_party_mappings',actor,requestId:'mapping-create-retry',
      path:{tenantId:'mapping-target'},query:{},headers:{'Idempotency-Key':'mapping-create-key'},
      body:{systemCode:'erp',externalTenantId:'external-erp',description:'ERP connection',secretRef:'opaque-mapping-secret-v1'},
    });
    assert.deepEqual(replay.body,created.body,'same create intent returns the durable mapping without replaying writes');
    await assert.rejects(handlers.post_api_v1_tenants_tenantId_third_party_mappings({
      operationId:'post_api_v1_tenants_tenantId_third_party_mappings',actor,requestId:'mapping-create-conflict',
      path:{tenantId:'mapping-target'},query:{},headers:{'Idempotency-Key':'mapping-create-key'},
      body:{systemCode:'erp',externalTenantId:'different-external',description:'ERP connection',secretRef:'opaque-mapping-secret-v1'},
    }),/IDEMPOTENCY_CONFLICT/);

    const patched = await handlers.patch_api_v1_tenants_tenantId_third_party_mappings_recordId_({
      operationId:'patch_api_v1_tenants_tenantId_third_party_mappings_recordId_',actor,requestId:'mapping-patch-request',
      path:{tenantId:'mapping-target',recordId:original.id},query:{},headers:{},
      body:{expectedVersion:2,systemCode:'erp-primary',externalTenantName:'Production ERP',description:'Primary ERP',secretRef:'opaque-mapping-secret-v2'},
    });
    assert.deepEqual(patched.body,{id:original.id,version:3,state:'ACTIVE',systemCode:'erp-primary',externalTenantId:'external-erp',
      externalTenantName:'Production ERP',description:'Primary ERP',secretConfigured:true});
    assert.equal('secretRef' in (patched.body as object),false);
    const updatedBinding = await fixture.pool.query<{secret_ref:string;owner_version:number}>(
      "SELECT secret_ref,owner_version::int AS owner_version FROM foundation.secret_binding WHERE owner_kind='THIRD_PARTY_MAPPING' AND owner_id=$1 AND owner_slot='runtime'",
      [original.id]);
    assert.deepEqual(updatedBinding.rows,[{secret_ref:'opaque-mapping-secret-v2',owner_version:3}]);
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='third-mapping.update'")).rows[0]?.request_id,
      'mapping-patch-request');

    const secretOnly = await handlers.patch_api_v1_tenants_tenantId_third_party_mappings_recordId_({
      operationId:'patch_api_v1_tenants_tenantId_third_party_mappings_recordId_',actor,requestId:'mapping-secret-only-request',
      path:{tenantId:'mapping-target',recordId:original.id},query:{},headers:{},
      body:{expectedVersion:3,secretRef:'opaque-mapping-secret-v3'},
    });
    assert.deepEqual(secretOnly.body,{...patched.body,version:4});
    assert.equal((await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE action='third-mapping.update' AND request_id='mapping-secret-only-request'")).rows[0]?.request_id,
      'mapping-secret-only-request');

    await assert.rejects(handlers.patch_api_v1_tenants_tenantId_third_party_mappings_recordId_({
      operationId:'patch_api_v1_tenants_tenantId_third_party_mappings_recordId_',actor,requestId:'mapping-cross-tenant',
      path:{tenantId:'mapping-other',recordId:original.id},query:{},headers:{},body:{expectedVersion:4,systemCode:'forged'},
    }),/NOT_FOUND/);
  } finally { await fixture.close(); }
});

test('third-party mapping DELETE binds record id, tenant path and strong If-Match to the current version', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const mapping = await service.register(actor, { tenantId: 'mapping-target', systemCode: 'erp', externalTenantId: 'external-erp' });
    const handlers = createTenantThirdMappingApiHandlers(service);
    const invoke = (tenantId: string, ifMatch: string) => handlers.delete_api_v1_tenants_tenantId_third_party_mappings_recordId_({
      operationId: 'delete_api_v1_tenants_tenantId_third_party_mappings_recordId_', actor, requestId: 'mapping-delete-request',
      path: { tenantId, recordId: mapping.id }, headers: { 'If-Match': ifMatch },
    });

    await assert.rejects(invoke('mapping-target', '"2"'), /VERSION_CONFLICT/);
    await assert.rejects(invoke('mapping-other', '"1"'), /NOT_FOUND/);
    await assert.rejects(invoke('mapping-target', 'W/"1"'), /INVALID_INPUT/);

    const result = await invoke('mapping-target', '"1"');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      id: mapping.id, systemCode: 'erp', externalTenantId: 'external-erp', secretConfigured:false, state: 'INACTIVE', version: 2,
    });
    assert.equal(JSON.stringify(result.body).includes('tenantId'), false);
  } finally { await fixture.close(); }
});

test('effective third-party mapping API pages nearest inherited values without exposing source tenant identifiers', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    await service.register(actor, { tenantId: 'mapping-parent', systemCode: 'alpha', externalTenantId: 'parent-alpha' });
    await service.register(actor, { tenantId: 'mapping-target', systemCode: 'alpha', externalTenantId: 'target-alpha' });
    await service.register(actor, { tenantId: 'mapping-parent', systemCode: 'beta', externalTenantId: 'parent-beta' });
    await service.register(actor, { tenantId: 'mapping-parent', systemCode: 'gamma', externalTenantId: 'parent-gamma' });
    const targetGamma = await service.register(actor, { tenantId: 'mapping-target', systemCode: 'gamma', externalTenantId: 'target-gamma' });
    await service.disable(actor, { tenantId: 'mapping-target', systemCode: 'gamma', expectedVersion: targetGamma.version });
    const handlers = createTenantThirdMappingApiHandlers(service);

    const first = await handlers.get_api_v1_tenants_tenantId_effective_third_party_mappings({
      operationId: 'get_api_v1_tenants_tenantId_effective_third_party_mappings', actor, requestId: 'effective-map-page-1',
      path: { tenantId: 'mapping-target' }, query: { limit: 2 },
    });
    const firstBody = first.body as { items: readonly Record<string, unknown>[]; nextCursor: string | null; requestId: string };
    assert.deepEqual(firstBody.items.map(item => item.systemCode), ['alpha', 'beta']);
    assert.equal(firstBody.items[0]?.externalTenantId, 'target-alpha');
    assert.equal('sourceTenantId' in firstBody.items[0]!, false);
    assert.equal(firstBody.requestId, 'effective-map-page-1');
    assert.ok(firstBody.nextCursor);

    const second = await handlers.get_api_v1_tenants_tenantId_effective_third_party_mappings({
      operationId: 'get_api_v1_tenants_tenantId_effective_third_party_mappings', actor, requestId: 'effective-map-page-2',
      path: { tenantId: 'mapping-target' }, query: { limit: 2, cursor: firstBody.nextCursor! },
    });
    const secondBody = second.body as { items: readonly Record<string, unknown>[]; nextCursor: string | null };
    assert.deepEqual(secondBody.items.map(item => item.systemCode), ['gamma']);
    assert.equal(secondBody.items[0]?.externalTenantId, 'parent-gamma');
    assert.equal(secondBody.nextCursor, null);
    await assert.rejects(service.listEffectivePage(actor, 'mapping-other', 2, firstBody.nextCursor!), /INVALID_INPUT/);
  } finally { await fixture.close(); }
});

test('target-only manager can read the explicitly defined effective ancestor mapping for its tenant', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const platformActor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    await service.register(platformActor, { tenantId: 'mapping-parent', systemCode: 'erp', externalTenantId: 'parent-external', externalTenantName: 'Parent ERP' });
    const identity = new PgSessionIdentityAdapter(fixture.pool);
    await identity.registerSubject('third-map-target-reader');
    const token = await identity.issueSession('third-map-target-reader', 60_000);
    const targetActor = { ...await identity.verify(token), selectedTenantId: 'forged-selection' };
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('third-map-target-read','third-map-target-reader','SUBTREE','mapping-target',ARRAY['third-mapping:read'],false,'ACTIVE',1)");
    const effective = await service.resolveEffective(targetActor, 'mapping-target', 'erp');
    assert.equal(effective?.sourceTenantId, 'mapping-parent');
    assert.equal(effective?.mapping.externalTenantId, 'parent-external');
    assert.equal(effective?.mapping.externalTenantName, 'Parent ERP');
  } finally { await fixture.close(); }
});

test('duplicate concurrent mapping keys are rejected by PostgreSQL and unauthorized managers cannot read', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    const outcomes = await Promise.allSettled([
    service.register(actor, { tenantId: 'mapping-target', systemCode: 'same', externalTenantId: 'external-same' }),
    service.register(actor, { tenantId: 'mapping-target', systemCode: 'same', externalTenantId: 'external-same' }),
    ]);
    assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(x => x.status === 'rejected').length, 1);
    const loser = outcomes.find(x => x.status === 'rejected');
    assert.ok(loser?.status === 'rejected' && loser.reason instanceof TenantError && loser.reason.code === 'INVALID_TREE');
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('third-map-limited','third-map-admin','SUBTREE','mapping-target',ARRAY['third-mapping:read'],false,'ACTIVE',1)");
    await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['unrelated'] WHERE id='third-map-admin-grant'");
    await assert.rejects(service.getExact(actor, 'mapping-other', 'same'), /FORBIDDEN/);
  } finally { await fixture.close(); }
});

test('mapping database constraints enforce canonical identifiers for direct writers', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const values = (id: string, systemCode: string) => [id, 'mapping-target', systemCode, 'valid-external-id', 'ACTIVE', 1];
    const invalidRows: readonly (readonly [string, string])[] = [['', 'erp'], [' padded ', 'erp'], ['x'.repeat(129), 'erp'], ['valid-id', ' erp '], ['valid-code', 'x'.repeat(129)]];
    for (const [id, code] of invalidRows) {
      await assert.rejects(fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES($1,$2,$3,$4,$5,$6)`, values(id, code)));
    }
  } finally { await fixture.close(); }
});

test('outbox failure rolls back mapping metadata and expected version', async () => {
  const fixture = await createPgFixture();
  try {
    await seedTenants(fixture.pool);
    const actor = await authorize(fixture.pool);
    const service = new PgThirdMappingService(fixture.pool, { clock: { now: () => '2026-01-01T00:00:00.000Z' } });
    await fixture.pool.query(`CREATE FUNCTION foundation.reject_third_mapping_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.aggregate_id='third-mapping:mapping-target:erp' THEN RAISE EXCEPTION 'injected-outbox-failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_third_mapping_outbox BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.reject_third_mapping_outbox()`);
    await assert.rejects(service.register(actor, { tenantId: 'mapping-target', systemCode: 'erp', externalTenantId: 'external-erp' }), /injected-outbox-failure/);
    await fixture.pool.query('DROP TRIGGER reject_third_mapping_outbox ON foundation.outbox; DROP FUNCTION foundation.reject_third_mapping_outbox()');
    const rows = await fixture.pool.query<{ mapping_count: number; audit_count: number; outbox_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.third_party_tenant_mapping WHERE tenant_id='mapping-target') mapping_count,
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='third-mapping:mapping-target:erp') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='third-mapping:mapping-target:erp') outbox_count`);
    assert.deepEqual(rows.rows[0], { mapping_count: 0, audit_count: 0, outbox_count: 0 });
  } finally { await fixture.close(); }
});
