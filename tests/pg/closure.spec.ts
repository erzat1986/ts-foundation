import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTenantApiError } from '@ts-foundation/tenant-contracts';
import { TenantRegistry } from '../../packages/tenant-core/src/application/tenant-registry.js';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgSessionIdentityAdapter } from '../../packages/tenant-postgres/src/identity-adapter.js';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/index.js';
import { createPgFixture } from './fixture.js';
const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
await sessions.registerSubject('platform-owner');
const credential = await sessions.issueSession('platform-owner', 600_000);
const contextFactory = new TenantContextFactory(sessions, { async assertCanSelect() {} });
const actor = await contextFactory.create(credential, 'r');
await sessions.registerSubject('stranger');
const strangerCredential = await sessions.issueSession('stranger', 600_000);
const stranger = await contextFactory.create(strangerCredential, 'r');
await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('platform-owner-grant','platform-owner','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)");
const policy = {
  async checkManagement(a: typeof actor) { if (a.subjectId !== 'platform-owner') throw new Error('FORBIDDEN'); },
  async checkPlatform(a: typeof actor) { if (a.subjectId !== 'platform-owner') throw new Error('FORBIDDEN'); },
};
let seq = 0;
const registry = new TenantRegistry(new PgUnitOfWork(fixture.pool), policy, () => `id-${++seq}`, { now: () => '2026-01-01T00:00:00Z' });
const create = (name: string, parentId: string | null) => registry.createTenant(actor, { name, parentId, isolationMode: 'SHARED' });

test('T02/T04 creates two independent trees and persists exact ancestor closure', async () => {
  const r = await create('R', null); const a = await create('A', r.id); const a1 = await create('A1', a.id); const sibling = await create('A2', r.id); const other = await create('S', null);
  assert.deepEqual((await registry.listTreePage(actor, a1.id, 'ancestors', false, 100)).items.map(t => t.id), [a.id, r.id]);
  assert.deepEqual((await registry.listTreePage(actor, r.id, 'children', false, 100)).items.map(t => t.id).sort(), [a.id, sibling.id].sort());
  const descendants = (await registry.listTreePage(actor, r.id, 'descendants', true, 100)).items;
  assert.equal(descendants.filter(t => t.id === r.id).length, 1);
  assert.equal(descendants.some(t => t.id === other.id), false);
  assert.equal(descendants.length, 4);
  assert.equal((await registry.getTenant(actor, a1.id)).parentId, a.id);
  assert.equal(descendants.every(t => t.localState === 'INACTIVE' && t.provisioningState === 'PENDING'), true);
});
test('T02 subtree administrator may create only inside A while ordinary and out-of-scope identities leave no state', async () => {
  const rootA = await create('T02-A', null);
  const rootB = await create('T02-B', null);
  const managerSubject = `t02-manager-${++seq}`;
  const ordinarySubject = `t02-ordinary-${++seq}`;
  await sessions.registerSubject(managerSubject);
  await sessions.registerSubject(ordinarySubject);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:create-child'],false,'ACTIVE',1)`,[`t02-admin-${seq}`,managerSubject,rootA.id]);
  const manager = await contextFactory.create(await sessions.issueSession(managerSubject,600_000),rootA.id);
  const ordinary = await contextFactory.create(await sessions.issueSession(ordinarySubject,600_000),rootA.id);
  const scopedRegistry = new TenantRegistry(new PgUnitOfWork(fixture.pool),policy,()=>`t02-created-${++seq}`,{now:()=>new Date().toISOString()});

  const child = await scopedRegistry.createTenant(manager,{name:'T02-A-child',parentId:rootA.id,isolationMode:'SHARED'});
  assert.equal(child.parentId,rootA.id);
  assert.deepEqual((await fixture.pool.query<{ancestor_id:string;depth:number}>(`SELECT ancestor_id,depth FROM foundation.tenant_closure
    WHERE descendant_id=$1 ORDER BY depth,ancestor_id`,[child.id])).rows,[
    {ancestor_id:child.id,depth:0},{ancestor_id:rootA.id,depth:1},
  ]);

  const beforeDenied = await fixture.pool.query<{tenants:number;closure:number;audit:number;outbox:number}>(`SELECT
    (SELECT count(*)::int FROM foundation.tenant) tenants,
    (SELECT count(*)::int FROM foundation.tenant_closure) closure,
    (SELECT count(*)::int FROM foundation.audit) audit,
    (SELECT count(*)::int FROM foundation.outbox) outbox`);
  await assert.rejects(scopedRegistry.createTenant(ordinary,{name:'T02-N-denied',parentId:rootA.id,isolationMode:'SHARED'}),/FORBIDDEN/);
  await assert.rejects(scopedRegistry.createTenant(manager,{name:'T02-B-denied',parentId:rootB.id,isolationMode:'SHARED'}),/FORBIDDEN/);
  const afterDenied = await fixture.pool.query<{tenants:number;closure:number;audit:number;outbox:number}>(`SELECT
    (SELECT count(*)::int FROM foundation.tenant) tenants,
    (SELECT count(*)::int FROM foundation.tenant_closure) closure,
    (SELECT count(*)::int FROM foundation.audit) audit,
    (SELECT count(*)::int FROM foundation.outbox) outbox`);
  assert.deepEqual(afterDenied.rows,beforeDenied.rows,'both denied create paths must leave tenant, closure, audit and outbox unchanged');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.tenant WHERE name IN ('T02-N-denied','T02-B-denied')")).rows[0]?.n,0);
});
test('T02 rejects unauthorized creation and missing parents without partial records', async () => {
  const before = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant')).rows[0].n;
  await assert.rejects(registry.createTenant(stranger, { name: 'Denied', parentId: null, isolationMode: 'SHARED' }), /FORBIDDEN/);
  await assert.rejects(create('Missing', 'not-found'), error => {
    // Core 源码与包 dist 在该测试运行中是两份模块实例，按稳定错误码断言领域合同。
    assert.equal(typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined, 'NOT_FOUND');
    assert.equal(normalizeTenantApiError(error, 'missing-parent-request').status, 404);
    return true;
  });
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant')).rows[0].n, before);
});
test('T03 duplicate IDs and maximum depth roll back', async () => {
  const fixed = new TenantRegistry(new PgUnitOfWork(fixture.pool), policy, () => 'fixed', { now: () => '2026-01-01T00:00:00Z' }, 2);
  const fixedTenant = await fixed.createTenant(actor, { name: 'Fixed', parentId: null, isolationMode: 'SHARED' });
  await assert.rejects(fixed.createTenant(actor, { name: 'Duplicate', parentId: null, isolationMode: 'SHARED' }), error => {
    assert.equal(typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined, 'CONFLICT');
    assert.equal(normalizeTenantApiError(error, 'duplicate-id-request').status, 409);
    return true;
  });
  assert.equal((await fixture.pool.query('SELECT id FROM foundation.tenant WHERE id=$1', [fixedTenant.id])).rowCount, 1,
    'a duplicate generated ID must not remove or replace the existing tenant');
  const shallow = new TenantRegistry(new PgUnitOfWork(fixture.pool), policy, () => `id-${++seq}`, { now: () => '2026-01-01T00:00:00Z' }, 2);
  const child = await shallow.createTenant(actor, { name: 'Child', parentId: 'fixed', isolationMode: 'SHARED' });
  const beforeTooDeep = await fixture.pool.query('SELECT id,parent_id FROM foundation.tenant WHERE id=ANY($1::text[]) ORDER BY id', [['fixed',child.id]]);
  const closureBeforeTooDeep = await fixture.pool.query('SELECT ancestor_id,descendant_id,depth FROM foundation.tenant_closure WHERE descendant_id=ANY($1::text[]) ORDER BY ancestor_id,descendant_id', [['fixed',child.id]]);
  await assert.rejects(shallow.createTenant(actor, { name: 'Too deep', parentId: child.id, isolationMode: 'SHARED' }), error => {
    assert.equal(typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined, 'MAX_DEPTH');
    assert.equal(normalizeTenantApiError(error, 'max-depth-request').status, 409);
    return true;
  });
  assert.deepEqual((await fixture.pool.query('SELECT id,parent_id FROM foundation.tenant WHERE id=ANY($1::text[]) ORDER BY id', [['fixed',child.id]])).rows,
    beforeTooDeep.rows, 'a rejected depth overflow must preserve the existing tree');
  assert.deepEqual((await fixture.pool.query('SELECT ancestor_id,descendant_id,depth FROM foundation.tenant_closure WHERE descendant_id=ANY($1::text[]) ORDER BY ancestor_id,descendant_id', [['fixed',child.id]])).rows,
    closureBeforeTooDeep.rows, 'a rejected depth overflow must not alter closure edges');
});
test('concurrent child creation preserves closure and transaction audit/outbox', async () => {
  const root = await create('ConcurrentRoot', null);
  const children = await Promise.all(Array.from({ length: 8 }, (_, i) => create(`C${i}`, root.id)));
  const list = (await registry.listTreePage(actor, root.id, 'descendants', false, 100)).items;
  assert.equal(list.length, children.length);
  const rows = await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_closure WHERE descendant_id=ANY($1::text[])', [children.map(t => t.id)]);
  assert.equal(rows.rows[0].n, children.length * 2);
  const total = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant')).rows[0].n;
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox')).rows[0].n, total);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit')).rows[0].n, total);
});

test('closure repair is platform-only, audited and rejects cycles without replacing the old closure', async () => {
  const root = await create('RepairRoot', null); const child = await create('RepairChild', root.id);
  await assert.rejects(registry.rebuildClosure(stranger), /FORBIDDEN/);
  await fixture.pool.query('DELETE FROM foundation.tenant_closure WHERE ancestor_id=$1 AND descendant_id=$2', [root.id,child.id]);
  const auditBefore = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit')).rows[0].n;
  await registry.rebuildClosure(actor);
  assert.deepEqual((await registry.listTreePage(actor, child.id, 'ancestors', false, 100)).items.map(t => t.id), [root.id]);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit')).rows[0].n, auditBefore + 1);
  const before = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_closure')).rows[0].n;
  await fixture.pool.query('UPDATE foundation.tenant SET parent_id=$1 WHERE id=$2', [child.id,root.id]);
  await assert.rejects(registry.rebuildClosure(actor), /INVALID_TREE/);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_closure')).rows[0].n, before);
  await fixture.pool.query('UPDATE foundation.tenant SET parent_id=NULL WHERE id=$1', [root.id]);
});

test('rejects creation under incomplete or wrong-depth parent closure without partial state', async () => {
  const root = await create('CorruptRoot', null); const child = await create('CorruptChild', root.id);
  await fixture.pool.query('DELETE FROM foundation.tenant_closure WHERE ancestor_id=$1 AND descendant_id=$1', [root.id]);
  const before = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant')).rows[0].n;
  await assert.rejects(create('MustFailMissingSelf', root.id), /INVALID_TREE/);
  await registry.rebuildClosure(actor);
  await fixture.pool.query('DELETE FROM foundation.tenant_closure WHERE ancestor_id=$1 AND descendant_id=$2', [root.id,child.id]);
  await assert.rejects(create('MustFailMissingAncestor', child.id), /INVALID_TREE/);
  await registry.rebuildClosure(actor);
  await fixture.pool.query('UPDATE foundation.tenant_closure SET depth=9 WHERE ancestor_id=$1 AND descendant_id=$2', [root.id,child.id]);
  await assert.rejects(create('MustFailWrongDepth', child.id), /INVALID_TREE/);
  await registry.rebuildClosure(actor);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant')).rows[0].n, before);
});


test('closure rebuild accepts exactly 64 nodes and creation rejects the 65th', async () => {
  let parent = await create('DepthRoot', null);
  for (let depth = 2; depth <= 64; depth++) parent = await create(`Depth${depth}`, parent.id);
  await registry.rebuildClosure(actor);
  assert.equal((await registry.listTreePage(actor, parent.id, 'ancestors', true, 100)).items.length, 64);
  await assert.rejects(create('Depth65', parent.id), /MAX_DEPTH/);
});

test('direct closure mutation takes its own transaction advisory lock', async () => {
  await new PgUnitOfWork(fixture.pool).transaction(async tx => {
    await tx.tenants.insert({ id: 'direct-root', parentId: null, name: 'Direct', localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED', version: 1 });
    await tx.tenants.insertClosure('direct-root', null, []);
    const locks = await fixture.pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND classid=73001 AND objid=1 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
    assert.ok(locks.rows[0].n > 0);
  });
});
