import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantRegistry } from '../../packages/tenant-core/src/application/tenant-registry.js';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/index.js';
import { createPgFixture } from './fixture.js';
const fixture = await createPgFixture();
after(() => fixture.close());
const actor = { subjectId: 'platform-owner', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z', selectedTenantId: 'r' };
const policy = {
  async checkManagement(a: typeof actor) { if (a.subjectId !== 'platform-owner') throw new Error('FORBIDDEN'); },
  async checkPlatform(a: typeof actor) { if (a.subjectId !== 'platform-owner') throw new Error('FORBIDDEN'); },
};
let seq = 0;
const registry = new TenantRegistry(new PgUnitOfWork(fixture.pool), policy, () => `id-${++seq}`, { now: () => '2026-01-01T00:00:00Z' });
const create = (name: string, parentId: string | null) => registry.createTenant(actor, { name, parentId, isolationMode: 'SHARED' });

test('T02/T04 creates two independent trees and persists exact ancestor closure', async () => {
  const r = await create('R', null); const a = await create('A', r.id); const a1 = await create('A1', a.id); const sibling = await create('A2', r.id); const other = await create('S', null);
  assert.deepEqual((await registry.listTree(actor, a1.id, 'ancestors', false)).map(t => t.id), [a.id, r.id]);
  assert.deepEqual((await registry.listTree(actor, r.id, 'children', false)).map(t => t.id).sort(), [a.id, sibling.id].sort());
  const descendants = await registry.listTree(actor, r.id, 'descendants', true);
  assert.equal(descendants.filter(t => t.id === r.id).length, 1);
  assert.equal(descendants.some(t => t.id === other.id), false);
  assert.equal(descendants.length, 4);
  assert.equal((await registry.getTenant(actor, a1.id)).parentId, a.id);
  assert.equal(descendants.every(t => t.localState === 'INACTIVE' && t.provisioningState === 'PENDING'), true);
});
test('T02 rejects unauthorized creation and missing parents without partial records', async () => {
  const before = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant')).rows[0].n;
  await assert.rejects(registry.createTenant({ ...actor, subjectId: 'stranger' }, { name: 'Denied', parentId: null, isolationMode: 'SHARED' }), /FORBIDDEN/);
  await assert.rejects(create('Missing', 'not-found'), /NOT_FOUND/);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant')).rows[0].n, before);
});
test('T03 duplicate IDs and maximum depth roll back', async () => {
  const fixed = new TenantRegistry(new PgUnitOfWork(fixture.pool), policy, () => 'fixed', { now: () => '2026-01-01T00:00:00Z' }, 2);
  await fixed.createTenant(actor, { name: 'Fixed', parentId: null, isolationMode: 'SHARED' });
  await assert.rejects(fixed.createTenant(actor, { name: 'Duplicate', parentId: null, isolationMode: 'SHARED' }));
  const shallow = new TenantRegistry(new PgUnitOfWork(fixture.pool), policy, () => `id-${++seq}`, { now: () => '2026-01-01T00:00:00Z' }, 2);
  const child = await shallow.createTenant(actor, { name: 'Child', parentId: 'fixed', isolationMode: 'SHARED' });
  await assert.rejects(shallow.createTenant(actor, { name: 'Too deep', parentId: child.id, isolationMode: 'SHARED' }), /MAX_DEPTH/);
});
test('concurrent child creation preserves closure and transaction audit/outbox', async () => {
  const root = await create('ConcurrentRoot', null);
  const children = await Promise.all(Array.from({ length: 8 }, (_, i) => create(`C${i}`, root.id)));
  const list = await registry.listTree(actor, root.id, 'descendants', false);
  assert.equal(list.length, children.length);
  const rows = await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_closure WHERE descendant_id=ANY($1::text[])', [children.map(t => t.id)]);
  assert.equal(rows.rows[0].n, children.length * 2);
  const total = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant')).rows[0].n;
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox')).rows[0].n, total);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit')).rows[0].n, total);
});

test('closure repair is platform-only, audited and rejects cycles without replacing the old closure', async () => {
  const root = await create('RepairRoot', null); const child = await create('RepairChild', root.id);
  await assert.rejects(registry.rebuildClosure({ ...actor, subjectId: 'stranger' }), /FORBIDDEN/);
  await fixture.pool.query('DELETE FROM foundation.tenant_closure WHERE ancestor_id=$1 AND descendant_id=$2', [root.id,child.id]);
  const auditBefore = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit')).rows[0].n;
  await registry.rebuildClosure(actor);
  assert.deepEqual((await registry.listTree(actor, child.id, 'ancestors', false)).map(t => t.id), [root.id]);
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
  assert.equal((await registry.listTree(actor, parent.id, 'ancestors', true)).length, 64);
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
