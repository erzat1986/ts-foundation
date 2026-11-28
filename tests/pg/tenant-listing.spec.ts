import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createTenantRegistryApiHandlers, PgSessionIdentityAdapter, PgTenantRegistryService } from '@ts-foundation/tenant-postgres';
import { TenantError } from '@ts-foundation/tenant-core';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const clock = { now: () => new Date().toISOString() };

test('tenant registry facade rejects missing options and malformed pools at construction', () => {
  assert.throws(() => new PgTenantRegistryService(fixture.pool,undefined as never),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => new PgTenantRegistryService({query() { return Promise.resolve({rows:[]}); }} as never,{clock}),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  for (const maxDepth of [0,65,1.5]) {
    assert.throws(() => new PgTenantRegistryService(fixture.pool,{clock,maxDepth}),
      (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  }
});

async function createActor(subjectId: string, actions: readonly string[], scopeTenantId: string | null) {
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  const suffix = randomUUID().replaceAll('-', '');
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,$3,$4,$5,false,'ACTIVE',1)`, [`listing-admin-${suffix}`, subjectId, scopeTenantId === null ? 'PLATFORM' : 'SUBTREE', scopeTenantId, [...actions]]);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, scopeTenantId ?? 'platform');
  return { actor, subjectId, adminId: `listing-admin-${suffix}` };
}

test('managed tenant pages enforce live platform/subtree scope and keyset pagination', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const platform = await createActor(`listing-platform-${suffix}`, ['*'], null);
  const service = new PgTenantRegistryService(fixture.pool, { clock });

  const root = await service.createTenant(platform.actor, { name: `root-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const child = await service.createTenant(platform.actor, { name: `child-${suffix}`, parentId: root.id, isolationMode: 'SHARED' });
  const outside = await service.createTenant(platform.actor, { name: `outside-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const manager = await createActor(`listing-manager-${suffix}`, ['tenant:read'], root.id);

  const platformPage = await service.listManaged(platform.actor, 2);
  assert.equal(platformPage.items.length, 2);
  assert.ok(platformPage.items.every(item => typeof item.leaf === 'boolean' && item.blockingAncestorId !== undefined));
  assert.ok(platformPage.nextCursor);
  await assert.rejects(service.listManaged(platform.actor, 2, platformPage.nextCursor!, { search: 'different-filter' }), /INVALID_INPUT/);
  const platformTail = await service.listManaged(platform.actor, 100, platformPage.nextCursor!);
  const platformIds = [...platformPage.items, ...platformTail.items].map(item => item.id);
  assert.equal(platformIds.includes(root.id), true);
  assert.equal(platformIds.includes(child.id), true);
  assert.equal(platformIds.includes(outside.id), true);
  assert.equal(new Set(platformIds).size, platformIds.length);
  const apiPage = await createTenantRegistryApiHandlers(service).get_api_v1_tenants({
    operationId: 'get_api_v1_tenants', actor: platform.actor, requestId: 'tenant-page-request', query: { limit: 1 },
  });
  assert.equal(apiPage.status, 200);
  assert.equal((apiPage.body as { requestId: string }).requestId, 'tenant-page-request');
  assert.equal(((apiPage.body as { items: readonly unknown[] }).items).length, 1);

  const filtered = await service.listManaged(platform.actor, 20, undefined, {
    search: `child-${suffix}`, localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED',
  });
  assert.deepEqual(filtered.items.map(item => item.id), [child.id]);
  const filteredApi = await createTenantRegistryApiHandlers(service).get_api_v1_tenants({
    operationId: 'get_api_v1_tenants', actor: platform.actor, requestId: 'tenant-filter-request',
    query: { limit: 20, search: `child-${suffix}`, localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED' },
  });
  assert.deepEqual(((filteredApi.body as { items: readonly { id: string }[] }).items).map(item => item.id), [child.id]);

  const first = await service.listManaged(manager.actor, 1);
  assert.equal(first.items.length, 1);
  assert.ok(first.nextCursor);
  const second = await service.listManaged(manager.actor, 1, first.nextCursor!);
  assert.equal(second.items.length, 1);
  assert.notEqual(first.items[0]?.id, second.items[0]?.id);
  assert.deepEqual(new Set([first.items[0]?.id, second.items[0]?.id]), new Set([root.id, child.id]));

  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE id=$1", [manager.adminId]);
  assert.deepEqual((await service.listManaged(manager.actor, 10, first.nextCursor!)).items, []);
  await assert.rejects(service.getTenant(manager.actor, root.id), /FORBIDDEN/);
});

test('managed tenant listing waits for the shared tenant-tree lock before reading authorization scope', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const platform = await createActor(`listing-lock-${suffix}`, ['*'], null);
  const service = new PgTenantRegistryService(fixture.pool, { clock });
  const root = await service.createTenant(platform.actor, { name: `listing-lock-root-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const child = await service.createTenant(platform.actor, { name: `listing-lock-child-${suffix}`, parentId: root.id, isolationMode: 'SHARED' });
  const manager = await createActor(`listing-lock-manager-${suffix}`, ['tenant:read'], root.id);
  const blocker = await fixture.pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT pg_advisory_xact_lock(73001, 1)');
  const listing = service.listManaged(manager.actor, 10);
  listing.catch(() => undefined);
  try {
    const state = await Promise.race([
      listing.then(() => 'resolved'),
      new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), 50)),
    ]);
    assert.equal(state, 'blocked', 'listing must wait while a tenant-tree mutation owns the exclusive lock');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  assert.deepEqual((await listing).items.map(item => item.id), [child.id, root.id].sort());
});

test('tenant tree API returns bounded depth/id keyset pages and rejects a cursor outside the requested relation', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const platform = await createActor(`tree-page-platform-${suffix}`, ['*'], null);
  const service = new PgTenantRegistryService(fixture.pool, { clock });
  const root = await service.createTenant(platform.actor, { name: `tree-root-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const childA = await service.createTenant(platform.actor, { name: `tree-a-${suffix}`, parentId: root.id, isolationMode: 'SHARED' });
  const childB = await service.createTenant(platform.actor, { name: `tree-b-${suffix}`, parentId: root.id, isolationMode: 'SHARED' });
  const grandchild = await service.createTenant(platform.actor, { name: `tree-grandchild-${suffix}`, parentId: childA.id, isolationMode: 'SHARED' });

  const first = await service.listTreePage(platform.actor, root.id, 'descendants', true, 2);
  assert.equal(first.items.length, 2);
  assert.ok(first.nextCursor);
  const second = await service.listTreePage(platform.actor, root.id, 'descendants', true, 2, first.nextCursor!);
  const all = [...first.items, ...second.items];
  const expectedIds = [root.id, ...[childA.id, childB.id].sort(), grandchild.id];
  assert.deepEqual(all.map(item => item.id), expectedIds);
  assert.deepEqual(new Set(all.map(item => item.id)), new Set([root.id, childA.id, childB.id, grandchild.id]));
  assert.equal(second.nextCursor, null);
  await assert.rejects(service.listTreePage(platform.actor, root.id, 'children', false, 2, first.nextCursor!), /INVALID_INPUT/);
  const treeCursor = JSON.parse(decodeURIComponent(first.nextCursor!)) as { depth: number };
  const staleDepthCursor = encodeURIComponent(JSON.stringify({ ...treeCursor, depth: treeCursor.depth + 1 }));
  await assert.rejects(service.listTreePage(platform.actor, root.id, 'descendants', true, 2, staleDepthCursor), /INVALID_INPUT/);
  const overflowDepthCursor = encodeURIComponent(JSON.stringify({ ...treeCursor, depth: 2_147_483_648 }));
  await assert.rejects(service.listTreePage(platform.actor, root.id, 'descendants', true, 2, overflowDepthCursor), /INVALID_INPUT/);
  assert.deepEqual(all.map(item => item.depth), [0, 1, 1, 2]);
  assert.deepEqual(new Map(all.map(item => [item.id, item.leaf])), new Map([
    [root.id, false], [childA.id, false], [childB.id, true], [grandchild.id, true],
  ]));
  assert.ok(all.every(item => item.effectiveActive === false));

  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE',provisioning_state='READY' WHERE id=ANY($1::text[])",
    [[root.id, childA.id, childB.id, grandchild.id]]);
  assert.equal((await service.getTenant(platform.actor, grandchild.id)).effectiveActive, true);
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='INACTIVE' WHERE id=$1", [root.id]);
  const blocked = await service.getTenant(platform.actor, grandchild.id);
  assert.equal(blocked.effectiveActive, false,
    'an inactive ancestor blocks effective activity even when the tenant itself is active and ready');
  assert.equal(blocked.blockingAncestorId, root.id);

  const handlers = createTenantRegistryApiHandlers(service);
  const apiPage = await handlers.get_api_v1_tenants_tenantId_tree({
    operationId: 'get_api_v1_tenants_tenantId_tree', actor: platform.actor, requestId: 'tree-page-request',
    path: { tenantId: root.id }, query: { relation: 'children', limit: 1 },
  });
  assert.equal(apiPage.status, 200);
  assert.equal((apiPage.body as { requestId: string }).requestId, 'tree-page-request');
  assert.equal(((apiPage.body as { items: readonly unknown[] }).items).length, 1);

  await assert.rejects(service.listTreePage(platform.actor, root.id, 'descendants', false, 10, `outside-${suffix}`), /INVALID_INPUT/);
});

test('tenant tree pagination rejects a cursor after a closure rebuild changes the tree version', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const platform = await createActor(`tree-snapshot-platform-${suffix}`, ['*'], null);
  const service = new PgTenantRegistryService(fixture.pool, { clock });
  const root = await service.createTenant(platform.actor, { name: `tree-snapshot-root-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  await service.createTenant(platform.actor, { name: `tree-snapshot-child-a-${suffix}`, parentId: root.id, isolationMode: 'SHARED' });
  await service.createTenant(platform.actor, { name: `tree-snapshot-child-b-${suffix}`, parentId: root.id, isolationMode: 'SHARED' });

  const first = await service.listTreePage(platform.actor, root.id, 'descendants', false, 1);
  assert.ok(first.nextCursor);
  await service.rebuildClosure(platform.actor);
  await assert.rejects(service.listTreePage(platform.actor, root.id, 'descendants', false, 1, first.nextCursor!),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('tenant tree lookup matches the exact tenant id instead of a similar prefix', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const platform = await createActor(`tree-prefix-platform-${suffix}`, ['*'], null);
  const service = new PgTenantRegistryService(fixture.pool, { clock });
  const rootId = `tree-prefix-root-${suffix}`;
  await fixture.pool.query(`
    INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,NULL,'prefix root','ACTIVE','READY','SHARED',1),
      ('a',$1,'a','ACTIVE','READY','SHARED',1),('aa',$1,'aa','ACTIVE','READY','SHARED',1)`, [rootId]);
  await fixture.pool.query(`INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth)
    VALUES($1,$1,0),('a','a',0),('aa','aa',0),($1,'a',1),($1,'aa',1)`, [rootId]);

  const page = await service.listTreePage(platform.actor, 'a', 'descendants', true, 10);
  assert.deepEqual(page.items.map(item => item.id), ['a']);
  assert.equal(page.items.some(item => item.id === 'aa'), false);
});

test('tenant metadata PATCH is path-bound, versioned, authorized and audited with requestId', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const platform = await createActor(`tenant-metadata-platform-${suffix}`, ['*'], null);
  const service = new PgTenantRegistryService(fixture.pool, { clock });
  const tenant = await service.createTenant(platform.actor, { name: `before-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const patch = createTenantRegistryApiHandlers(service).patch_api_v1_tenants_tenantId_;
  const updated = await patch({ operationId: 'patch_api_v1_tenants_tenantId_', actor: platform.actor,
    requestId: `tenant-metadata-request-${suffix}`, path: { tenantId: tenant.id },
    body: { expectedVersion: 1, name: `after-${suffix}`, orderKey: `order-${suffix}`, description: 'metadata' } });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body, { ...tenant, name: `after-${suffix}`, orderKey: `order-${suffix}`, description: 'metadata', version: 2 });
  const persisted = await fixture.pool.query('SELECT name,order_key,description,version FROM foundation.tenant WHERE id=$1', [tenant.id]);
  assert.deepEqual(persisted.rows, [{ name: `after-${suffix}`, order_key: `order-${suffix}`, description: 'metadata', version: 2 }]);
  const audit = await fixture.pool.query("SELECT request_id FROM foundation.audit WHERE aggregate_id=$1 AND action='tenant.metadata.updated'", [tenant.id]);
  assert.deepEqual(audit.rows, [{ request_id: `tenant-metadata-request-${suffix}` }]);
  const outbox = await fixture.pool.query<{ type:string; payload:unknown; aggregate_version:number }>(`SELECT o.type,o.payload,o.aggregate_version::int
    FROM foundation.outbox o JOIN foundation.audit a ON a.event_id=o.event_id
    WHERE a.aggregate_id=$1 AND a.action='tenant.metadata.updated'`,[tenant.id]);
  assert.deepEqual(outbox.rows,[{type:'tenant.metadata.updated',payload:{aggregateId:tenant.id},aggregate_version:2}]);
  await assert.rejects(patch({ operationId: 'patch_api_v1_tenants_tenantId_', actor: platform.actor,
    requestId: `tenant-metadata-stale-${suffix}`, path: { tenantId: tenant.id }, body: { expectedVersion: 1, name: 'stale' } }), /VERSION_CONFLICT/);
  const afterStale = await fixture.pool.query('SELECT name,order_key,description,version FROM foundation.tenant WHERE id=$1',[tenant.id]);
  assert.deepEqual(afterStale.rows,persisted.rows,'stale metadata CAS must not mutate any field');
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND request_id=$2",[tenant.id,`tenant-metadata-stale-${suffix}`])).rowCount,0);
  await assert.rejects(patch({ operationId: 'patch_api_v1_tenants_tenantId_', actor: platform.actor,
    requestId: `tenant-metadata-too-long-${suffix}`, path: { tenantId: tenant.id },
    body: { expectedVersion: 2, description: 'x'.repeat(2001) } }), /INVALID_INPUT/);
  await assert.rejects(fixture.pool.query('UPDATE foundation.tenant SET description=$1 WHERE id=$2', ['x'.repeat(2001), tenant.id]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
});
