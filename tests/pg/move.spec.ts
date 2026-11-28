import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES, TenantRegistry, calculateSubtreeMoveClosureDelta } from '@ts-foundation/tenant-core';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/index.js';
import { PgBusinessGrantRepository } from '../../packages/tenant-postgres/src/business-grant-repository.js';
import type { TransactionQuery } from '../../packages/tenant-postgres/src/tenant-repository.js';
import { PgTenantRepository } from '../../packages/tenant-postgres/src/tenant-repository.js';
import { PgSessionIdentityAdapter } from '../../packages/tenant-postgres/src/identity-adapter.js';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
await sessions.registerSubject('move-owner');
const credential = await sessions.issueSession('move-owner', 600_000);
const actor = await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(credential, 'root-a');
await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('move-owner-grant','move-owner','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)");
const policy = { async checkManagement() {}, async checkPlatform() {} };
let sequence = 0;
const registry = new TenantRegistry(new PgUnitOfWork(fixture.pool), policy, () => `move-${++sequence}`, { now: () => '2026-01-01T00:00:00Z' });
const create = (parentId: string | null) => registry.createTenant(actor, { name: `tenant-${sequence + 1}`, parentId, isolationMode: 'SHARED' });

test('T12 repository atomically moves the root and only replaces external closure edges', async () => {
  const rootA = await create(null);
  const oldParent = await create(rootA.id);
  const source = await create(oldParent.id);
  const child = await create(source.id);
  const rootB = await create(null);
  const newParent = await create(rootB.id);
  const before = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0].version);
  const delta = calculateSubtreeMoveClosureDelta({
    sourceId: source.id,
    newParentId: newParent.id,
    oldParentAncestors: [{ id: oldParent.id, parentId: rootA.id }, { id: rootA.id, parentId: null }],
    newParentAncestors: [{ id: newParent.id, parentId: rootB.id }, { id: rootB.id, parentId: null }],
    subtree: [{ id: source.id, parentId: oldParent.id, relativeDepth: 0 }, { id: child.id, parentId: source.id, relativeDepth: 1 }],
    maxDepth: 64,
  });

  await new PgUnitOfWork(fixture.pool).transaction(tx => tx.tenants.moveSubtree(source.id, oldParent.id, newParent.id, source.version, newParent.version, before, [source.id, child.id], [], '2026-01-01T00:00:00Z', delta));

  const moved = await registry.getTenant(actor, source.id);
  assert.equal(moved.parentId, newParent.id);
  assert.equal(moved.version, source.version + 1);
  assert.deepEqual((await registry.listTreePage(actor, source.id, 'ancestors', false, 100)).items.map(t => t.id), [newParent.id, rootB.id]);
  assert.deepEqual((await registry.listTreePage(actor, child.id, 'ancestors', false, 100)).items.map(t => t.id), [source.id, newParent.id, rootB.id]);
  const closure = await fixture.pool.query('SELECT ancestor_id,descendant_id,depth FROM foundation.tenant_closure WHERE descendant_id=ANY($1::text[]) ORDER BY descendant_id,depth,ancestor_id', [[source.id, child.id]]);
  assert.equal(closure.rows.some(row => [oldParent.id, rootA.id].includes(row.ancestor_id)), false);
  assert.deepEqual(closure.rows.map(row => [row.ancestor_id, row.descendant_id, row.depth]), [
    [source.id, source.id, 0], [newParent.id, source.id, 1], [rootB.id, source.id, 2],
    [child.id, child.id, 0], [source.id, child.id, 1], [newParent.id, child.id, 2], [rootB.id, child.id, 3],
  ]);
  assert.equal(Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0].version), before + 1);
});

test('grant snapshot rejects non-string runtime tenant ids with INVALID_INPUT', async () => {
  const query = (async () => { throw new Error('query must not run for invalid input'); }) as unknown as TransactionQuery;
  const repository = new PgBusinessGrantRepository(query);
  await assert.rejects(repository.listActiveDescendantGrants([42 as unknown as string], '2026-01-01T00:00:00.000Z'),
    error => typeof error === 'object' && error !== null && 'code' in error && error.code === 'INVALID_INPUT');
});

test('grant snapshot bounds candidate rows before materializing the full result', async () => {
  let statement = '';
  const rows = Array.from({ length: MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES + 1 }, (_, index) => ({
    id: `grant-${index}`, subject_id: 'reader', target_tenant_id: 'tenant', resource: 'reports', actions: ['read'], include_descendants: true,
    valid_from: '2026-01-01T00:00:00.000Z', expires_at: '2027-01-01T00:00:00.000Z', state: 'ACTIVE' as const, version: 1,
  }));
  const query = (async (sql: string) => { statement = sql; return { rows, rowCount: rows.length }; }) as unknown as TransactionQuery;
  const repository = new PgBusinessGrantRepository(query);
  await assert.rejects(repository.listActiveDescendantGrants(['tenant'], '2026-06-01T00:00:00.000Z'), /MOVE_LIMIT_EXCEEDED/);
  assert.match(statement, /LIMIT \$3/);
});

test('tenant repository rejects malformed or oversized move snapshots before issuing SQL', async () => {
  const query = (async () => { throw new Error('database query must not run for invalid snapshots'); }) as unknown as TransactionQuery;
  const repository = new PgTenantRepository(query);
  const validDelta = { remove: [], add: [] } as const;
  await assert.rejects(repository.moveSubtree('source', 'old', 'new', 1, 1, 1, [42 as unknown as string], [], '2026-01-01T00:00:00.000Z', validDelta),
    error => typeof error === 'object' && error !== null && 'code' in error && error.code === 'INVALID_INPUT');
  const tooManyNodes = Array.from({ length: 10_001 }, (_, index) => `tenant-${index}`);
  await assert.rejects(repository.moveSubtree('source', 'old', 'new', 1, 1, 1, tooManyNodes, [], '2026-01-01T00:00:00.000Z', validDelta),
    error => typeof error === 'object' && error !== null && 'code' in error && error.code === 'INVALID_INPUT');
  const oversizedDelta = { remove: new Array(200_001), add: [] } as unknown as { remove: []; add: [] };
  await assert.rejects(repository.moveSubtree('source', 'old', 'new', 1, 1, 1, ['source'], [], '2026-01-01T00:00:00.000Z', oversizedDelta),
    error => typeof error === 'object' && error !== null && 'code' in error && error.code === 'INVALID_INPUT');
});

test('tenant ancestor lookup applies a caller supplied recursion bound', async () => {
  let statement = ''; let parameters: unknown[] = [];
  const query = (async (sql: string, values?: unknown[]) => { statement = sql; parameters = values ?? []; return { rows: [] }; }) as unknown as TransactionQuery;
  await new PgTenantRepository(query).listAncestors('target-tenant', 64);
  assert.match(statement, /c\.depth BETWEEN \$4 AND \$5/);
  assert.match(statement, /LIMIT \$6/);
  assert.equal(parameters[5], 65, 'the extra row detects an over-depth lineage before returning the bounded result');
});

test('tenant ancestor lookup rejects the extra sentinel row beyond the configured depth', async () => {
  const query = (async () => ({ rows: Array.from({ length: 65 }, (_, index) => ({ id: `ancestor-${index}` })), rowCount: 65 })) as unknown as TransactionQuery;
  await assert.rejects(new PgTenantRepository(query).listAncestors('target-tenant', 64), /MAX_DEPTH/);
});

test('validated subtree preserves MAX_DEPTH when the depth boundary is reached below the node cap', async () => {
  let call = 0;
  const rows = Array.from({ length: 65 }, (_, depth) => ({
    id: `depth-${depth}`, closure_id: `depth-${depth}`, parent_id: depth === 0 ? null : `depth-${depth - 1}`, depth,
  }));
  const query = (async () => {
    call += 1;
    if (call === 1) return { rows: [{ id: 'depth-0' }], rowCount: 1 };
    if (call === 2) return { rows, rowCount: rows.length };
    if (call === 3) return { rows: [{ id: 'depth-65' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }) as unknown as TransactionQuery;
  await assert.rejects(new PgTenantRepository(query).getValidatedSubtree('depth-0', 64, 100),
    error => typeof error === 'object' && error !== null && 'code' in error && error.code === 'MAX_DEPTH');
});

test('T12 repository prevents a persisted move from creating a 65-node destination path', async () => {
  let target = await create(null);
  for (let depth = 1; depth < 64; depth += 1) target = await create(target.id);
  const oldRoot = await create(null);
  const source = await create(oldRoot.id);
  const treeVersion = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version);
  await assert.rejects(new PgUnitOfWork(fixture.pool).transaction(tx => tx.tenants.moveSubtree(
    source.id, oldRoot.id, target.id, source.version, target.version, treeVersion, [source.id], [], '2026-01-01T00:00:00Z', { remove: [], add: [] },
  )), /MAX_DEPTH/);
  assert.equal((await registry.getTenant(actor, source.id)).parentId, oldRoot.id);
});

test('T12 stale tree version and failed closure writes leave the move fully rolled back', async () => {
  const rootA = await create(null);
  const oldParent = await create(rootA.id);
  const source = await create(oldParent.id);
  const rootB = await create(null);
  const newParent = await create(rootB.id);
  const readVersion = async () => Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0].version);
  const delta = calculateSubtreeMoveClosureDelta({
    sourceId: source.id, newParentId: newParent.id, oldParentAncestors: [{ id: oldParent.id, parentId: rootA.id }, { id: rootA.id, parentId: null }],
    newParentAncestors: [{ id: newParent.id, parentId: rootB.id }, { id: rootB.id, parentId: null }], subtree: [{ id: source.id, parentId: oldParent.id, relativeDepth: 0 }], maxDepth: 64,
  });
  const uow = new PgUnitOfWork(fixture.pool);
  const staleVersion = await readVersion() - 1;
  await assert.rejects(uow.transaction(tx => tx.tenants.moveSubtree(source.id, oldParent.id, newParent.id, source.version, newParent.version, staleVersion, [source.id], [], '2026-01-01T00:00:00Z', delta)), /VERSION_CONFLICT/);
  const versionBeforeFailure = await readVersion();
  await assert.rejects(uow.transaction(tx => tx.tenants.moveSubtree(source.id, oldParent.id, newParent.id, source.version, newParent.version, versionBeforeFailure, [source.id], [], '2026-01-01T00:00:00Z', {
    remove: [{ ancestorId: 'missing-edge', descendantId: source.id, depth: 1 }], add: delta.add,
  })), /INVALID_TREE/);
  assert.equal((await registry.getTenant(actor, source.id)).parentId, oldParent.id);
  assert.equal((await registry.getTenant(actor, source.id)).version, source.version);
  assert.equal(await readVersion(), versionBeforeFailure);
  assert.deepEqual((await registry.listTreePage(actor, source.id, 'ancestors', false, 100)).items.map(t => t.id), [oldParent.id, rootA.id]);
});

test('T12 rejects a stale destination tenant version before changing parent or closure', async () => {
  const rootA = await create(null);
  const oldParent = await create(rootA.id);
  const source = await create(oldParent.id);
  const rootB = await create(null);
  const newParent = await create(rootB.id);
  const before = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0].version);
  const delta = calculateSubtreeMoveClosureDelta({ sourceId: source.id, newParentId: newParent.id,
    oldParentAncestors: [{ id: oldParent.id, parentId: rootA.id }, { id: rootA.id, parentId: null }], newParentAncestors: [{ id: newParent.id, parentId: rootB.id }, { id: rootB.id, parentId: null }],
    subtree: [{ id: source.id, parentId: oldParent.id, relativeDepth: 0 }], maxDepth: 64 });

  await assert.rejects(new PgUnitOfWork(fixture.pool).transaction(tx =>
    tx.tenants.moveSubtree(source.id, oldParent.id, newParent.id, source.version, newParent.version + 1, before, [source.id], [], '2026-01-01T00:00:00Z', delta)), /VERSION_CONFLICT/);

  assert.equal((await registry.getTenant(actor, source.id)).parentId, oldParent.id);
  assert.equal(Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0].version), before);
  assert.deepEqual((await registry.listTreePage(actor, source.id, 'ancestors', false, 100)).items.map(t => t.id), [oldParent.id, rootA.id]);
});

test('T12 repository rejects a fabricated closure delta that targets an unrelated edge', async () => {
  const rootA = await create(null);
  const oldParent = await create(rootA.id);
  const source = await create(oldParent.id);
  const rootB = await create(null);
  const newParent = await create(rootB.id);
  const before = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version);
  const delta = calculateSubtreeMoveClosureDelta({ sourceId: source.id, newParentId: newParent.id,
    oldParentAncestors: [{ id: oldParent.id, parentId: rootA.id }, { id: rootA.id, parentId: null }], newParentAncestors: [{ id: newParent.id, parentId: rootB.id }, { id: rootB.id, parentId: null }],
    subtree: [{ id: source.id, parentId: oldParent.id, relativeDepth: 0 }], maxDepth: 64 });
  const malicious = { ...delta, remove: [{ ancestorId: rootB.id, descendantId: newParent.id, depth: 1 }] };

  await assert.rejects(new PgUnitOfWork(fixture.pool).transaction(tx =>
    tx.tenants.moveSubtree(source.id, oldParent.id, newParent.id, source.version, newParent.version, before, [source.id], [], '2026-01-01T00:00:00Z', malicious)), /INVALID_TREE/);
  assert.equal((await registry.getTenant(actor, source.id)).parentId, oldParent.id);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_closure WHERE ancestor_id=$1 AND descendant_id=$2', [rootB.id, newParent.id])).rows[0]!.n, 1);
  assert.equal(Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version), before);
});

test('M06 reads one tree version and returns active descendant grants only for caller-supplied exact ancestor IDs', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('grant-ancestor','Ancestor','ACTIVE','READY','SHARED',1),('grant-other','Other','ACTIVE','READY','SHARED',1),('grant-unselected','Unselected','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.identity_subject(id) VALUES ('move-grantee'),('move-issuer')");
  await fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES
    ('move-active','move-grantee','grant-ancestor','reports',ARRAY['read'],true,clock_timestamp()-interval '1 day',clock_timestamp()+interval '1 day','ACTIVE',1,'move-issuer'),
    ('move-exact','move-grantee','grant-ancestor','reports',ARRAY['read'],false,clock_timestamp()-interval '1 day',clock_timestamp()+interval '1 day','ACTIVE',1,'move-issuer'),
    ('move-revoked','move-grantee','grant-ancestor','reports',ARRAY['read'],true,clock_timestamp()-interval '1 day',clock_timestamp()+interval '1 day','REVOKED',2,'move-issuer'),
    ('move-unselected','move-grantee','grant-unselected','reports',ARRAY['read'],true,clock_timestamp()-interval '1 day',clock_timestamp()+interval '1 day','ACTIVE',1,'move-issuer'),
    ('move-future','move-grantee','grant-ancestor','reports',ARRAY['read'],true,clock_timestamp()+interval '1 day',clock_timestamp()+interval '2 days','ACTIVE',1,'move-issuer'),
    ('move-expired','move-grantee','grant-ancestor','reports',ARRAY['read'],true,clock_timestamp()-interval '2 days',clock_timestamp()-interval '1 day','ACTIVE',1,'move-issuer')`);
  const expectedTreeVersion = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version);
  await new PgUnitOfWork(fixture.pool).transaction(async tx => {
    assert.equal(await tx.tenants.getTreeVersion(), expectedTreeVersion);
    const now = new Date().toISOString();
    assert.deepEqual((await tx.businessGrants.listActiveDescendantGrants(['grant-other', 'grant-ancestor'], now)).map(grant => grant.id), ['move-active']);
  });
});

test('T12 validated subtree rejects a result larger than its configured node limit', async () => {
  const root = await create(null);
  const child = await create(root.id);
  await assert.rejects(new PgUnitOfWork(fixture.pool).transaction(tx => tx.tenants.getValidatedSubtree(root.id, 64, 1)), /MOVE_LIMIT_EXCEEDED/);
  assert.equal((await registry.getTenant(actor, child.id)).parentId, root.id);
});

test('T12 validated subtree uses the bounded ordered closure index for overflow detection', async () => {
  const root = await create(null);
  const children = Array.from({ length: 256 }, (_, index) => `bounded-subtree-${index.toString().padStart(3, '0')}`);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version)
    SELECT child_id,$1,child_id,'ACTIVE','READY','SHARED',1 FROM unnest($2::text[]) AS child_id`, [root.id, children]);
  await fixture.pool.query(`INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth)
    SELECT $1,child_id,1 FROM unnest($2::text[]) AS child_id`, [root.id, children]);
  await fixture.pool.query('ANALYZE foundation.tenant_closure');

  const plan = await fixture.pool.query(`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT descendant_id,depth FROM foundation.tenant_closure
    WHERE ancestor_id=$1 AND depth <= $2 ORDER BY depth,descendant_id LIMIT 2`, [root.id, 64]);
  const top = plan.rows[0]!['QUERY PLAN'][0]!.Plan;
  const indexScan = top.Plans?.find((node: { 'Index Name'?: string; 'Actual Rows'?: number; 'Node Type': string }) =>
    node['Index Name'] === 'tenant_closure_subtree_page');
  assert.equal(top['Node Type'], 'Limit');
  assert.ok(indexScan, 'overflow lookup should use the ordered closure index and avoid a full sort');
  assert.equal(indexScan['Actual Rows'], 2, 'the ordered index scan should stop after the configured probe limit');
  const childPlan = await fixture.pool.query(`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT child.id FROM unnest($1::text[], $2::integer[]) AS parent(id,depth)
    JOIN foundation.tenant child ON child.parent_id=parent.id
    WHERE parent.depth=$3 LIMIT 1`, [[root.id], [1], 1]);
  const childPlanText = JSON.stringify(childPlan.rows[0]!['QUERY PLAN']);
  assert.match(childPlanText, /"Index Name":"tenant_parent_tree"/);
  assert.match(childPlanText, /"Actual Rows":1/);
  await assert.rejects(new PgUnitOfWork(fixture.pool).transaction(tx => tx.tenants.getValidatedSubtree(root.id, 64, 1)), /MOVE_LIMIT_EXCEEDED/);
});

test('T12 validated subtree still rejects missing and extra closure edges', async () => {
  const missingRoot = await create(null);
  const missingChild = await create(missingRoot.id);
  await fixture.pool.query('DELETE FROM foundation.tenant_closure WHERE ancestor_id=$1 AND descendant_id=$2', [missingRoot.id, missingChild.id]);
  await assert.rejects(new PgUnitOfWork(fixture.pool).transaction(tx => tx.tenants.getValidatedSubtree(missingRoot.id, 64)), /INVALID_TREE/);

  const extraRoot = await create(null);
  const outsider = await create(null);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$2,1)', [extraRoot.id, outsider.id]);
  await assert.rejects(new PgUnitOfWork(fixture.pool).transaction(tx => tx.tenants.getValidatedSubtree(extraRoot.id, 64)), /INVALID_TREE/);
});

test('T39 repository rechecks the active grant version snapshot inside the move transaction', async () => {
  const oldRoot = await create(null);
  const oldParent = await create(oldRoot.id);
  const source = await create(oldParent.id);
  const newRoot = await create(null);
  const target = await create(newRoot.id);
  await fixture.pool.query("INSERT INTO foundation.identity_subject(id) VALUES('repo-grantee'),('repo-issuer')");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('repo-snapshot-grant','repo-grantee',$1,'reports',ARRAY['read'],true,clock_timestamp()-interval '1 day',clock_timestamp()+interval '1 day','ACTIVE',3,'repo-issuer')", [target.id]);
  const treeVersion = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version);
  const evaluatedAt = new Date().toISOString();
  const delta = calculateSubtreeMoveClosureDelta({ sourceId: source.id, newParentId: target.id,
    oldParentAncestors: [{ id: oldParent.id, parentId: oldRoot.id }, { id: oldRoot.id, parentId: null }],
    newParentAncestors: [{ id: target.id, parentId: newRoot.id }, { id: newRoot.id, parentId: null }],
    subtree: [{ id: source.id, parentId: oldParent.id, relativeDepth: 0 }], maxDepth: 64 });

  await assert.rejects(new PgUnitOfWork(fixture.pool).transaction(tx => tx.tenants.moveSubtree(source.id, oldParent.id, target.id,
    source.version, target.version, treeVersion, [source.id], [], evaluatedAt, delta)), /VERSION_CONFLICT/);
  assert.equal((await registry.getTenant(actor, source.id)).parentId, oldParent.id);
  assert.equal(Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version), treeVersion);
});
