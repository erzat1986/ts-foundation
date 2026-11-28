import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { ConfigGroupNode, ConfigScope, ConfigValueNode } from '../../packages/tenant-core/src/model/config-node.js';
import { PgConfigNodeService } from '../../packages/tenant-postgres/src/config-node-service.js';
import { PgConfigNodeRepository } from '../../packages/tenant-postgres/src/config-node-repository.js';
import { createTenantConfigApiHandlers } from '../../packages/tenant-postgres/src/tenant-api-handlers.js';
import { tenantApiOperationById, tenantApiResponseSchema } from '../../packages/tenant-contracts/src/index.js';

test('config API rejects PostgreSQL integer versions above the storage maximum before service calls', async () => {
  const handlers = createTenantConfigApiHandlers({} as PgConfigNodeService);
  await assert.rejects(handlers.post_api_v1_tenants_tenantId_configs({
    actor, path: { tenantId: 'tenant' }, body: { type: 'GROUP', name: 'group', expectedVersion: 2_147_483_648 },
    requestId: 'version-overflow', headers: { 'Idempotency-Key': 'overflow' },
  } as never), /INVALID_INPUT/);
});

test('repository rejects malformed configuration scopes before querying', async () => {
  const repository = new PgConfigNodeRepository(async () => { throw new Error('unexpected query'); });
  for (const scope of [null, undefined, { type: 'PLATFORM', tenantId: 'other' }, { type: 'TENANT', tenantId: 'ok', extra: true }]) {
    await assert.rejects(repository.listSubtree(scope as never, 'group', 2), /INVALID_INPUT/);
  }
});

test('repository rejects a secret ConfigNode row whose setting is not the null placeholder', async () => {
  const results = [
    { rows: [{ id: 'PLATFORM', scope_type: 'PLATFORM', tenant_id: null, version: 1 }], rowCount: 1 },
    { rows: [{ id: 'secret-node', scope_id: 'PLATFORM', scope_type: 'PLATFORM', tenant_id: null, parent_id: 'group',
      node_type: 'VALUE', name: 'token', order_key: 'a', state: 'ACTIVE', version: 1, namespace: 'auth', config_key: 'token',
      setting: { mode: 'SET', value: 'must-not-coexist' }, secret_configured: true }], rowCount: 1 },
  ];
  const query = async () => results.shift() as never;
  const repository = new PgConfigNodeRepository(query as TransactionQuery);
  await assert.rejects(repository.list({ type: 'PLATFORM' }), /INVALID_TREE/);
});
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/uow.js';
import type { TransactionQuery } from '../../packages/tenant-postgres/src/tenant-repository.js';
import { createPgFixture } from './fixture.js';

const actor: TenantContext = { subjectId: 'config-admin', sessionRef: 'config-session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'untrusted' };
const makeService = (pool: Pool, clock = { now: () => '2026-01-01T00:00:00.000Z' }) => new PgConfigNodeService(pool, {
  authorization: { async checkManagement() {}, async checkPlatform() {} }, clock,
});

function instrumentResolutionValueQueries(pool: Pool, pauseFirst = false) {
  let count = 0;
  let announceFirstQuery!: () => void;
  let releaseFirstQuery!: () => void;
  const firstQuery = new Promise<void>(resolve => { announceFirstQuery = resolve; });
  const firstQueryGate = new Promise<void>(resolve => { releaseFirstQuery = resolve; });
  let hasPaused = false;
  const instrumentedPool = new Proxy(pool, { get(target, property, receiver) {
    if (property === 'connect') return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(clientTarget, clientProperty) {
        const value = Reflect.get(clientTarget, clientProperty, clientTarget);
        if (clientProperty === 'query') return async (...args: unknown[]) => {
          // 只计解析候选查询，事务元数据读取不参与缓存命中断言。
          if (typeof args[0] === 'string' && args[0].includes('WITH RECURSIVE value_nodes')) {
            count += 1;
            if (pauseFirst && !hasPaused) { hasPaused = true; announceFirstQuery(); await firstQueryGate; }
          }
          return Reflect.apply(value, clientTarget, args);
        };
        return typeof value === 'function' ? value.bind(clientTarget) : value;
      } });
    };
    const value = Reflect.get(target, property, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { pool: instrumentedPool, count: () => count, firstQuery, releaseFirstQuery: () => releaseFirstQuery() };
}

test('configuration node PG migration supports scope-isolated trees, values, versions and atomic audit/outbox', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('cfg-tenant',NULL,'Config tenant','ACTIVE','READY','SHARED',1),('other-tenant',NULL,'Other tenant','ACTIVE','READY','SHARED',1)");
    const service = makeService(fixture.pool);
    const root = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'platform', orderKey: 'a', expectedScopeVersion: 1 });
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting)
      VALUES('orphan-root-value','PLATFORM',NULL,'VALUE','orphan','a','ACTIVE',1,'ui','orphan','{"mode":"SET","value":true}')`),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    const tenantRoot = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'cfg-tenant' }, parentId: null, name: 'tenant', orderKey: 'a', expectedScopeVersion: 1 });
    const nested = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'cfg-tenant' }, parentId: tenantRoot.id, name: 'nested', orderKey: 'b', expectedScopeVersion: 2 });
    const value = await service.createValue(actor, { scope: tenantRoot.scope, parentId: nested.id, name: 'Color', orderKey: 'a', namespace: 'ui', key: 'color', setting: { mode: 'SET', value: '' }, expectedScopeVersion: 3 });

    await assert.rejects(service.createGroup(actor, { scope: tenantRoot.scope, parentId: 'missing-parent', name: 'orphan', orderKey: 'z', expectedScopeVersion: 4 }), /INVALID_TREE/);

    assert.deepEqual((await service.listConfigGroup(actor, { scope: tenantRoot.scope, groupId: tenantRoot.id })).map(node => node.id), [tenantRoot.id, nested.id, value.id]);
    assert.deepEqual((await service.listConfigGroup(actor, { scope: root.scope, groupId: root.id })).map(node => node.id), [root.id]);
    await assert.rejects(service.createValue(actor, { scope: tenantRoot.scope, parentId: nested.id, name: 'Duplicate', orderKey: 'b', namespace: 'ui', key: 'color', setting: { mode: 'SET', value: 0 }, expectedScopeVersion: 4 }), /INVALID_INPUT/);
    await assert.rejects(service.createGroup(actor, { scope: tenantRoot.scope, parentId: value.id, name: 'not-group', orderKey: 'a', expectedScopeVersion: 4 }), /INVALID_TREE/);
    await assert.rejects(service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'other-tenant' }, parentId: tenantRoot.id, name: 'cross-scope', orderKey: 'a', expectedScopeVersion: 1 }), /INVALID_TREE/);
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version)
      VALUES('direct-child','TENANT:cfg-tenant',$1,'GROUP','bad','z','ACTIVE',1)`, [value.id]), /parent must be a GROUP/);
    await assert.rejects(fixture.pool.query('UPDATE foundation.config_node SET parent_id=$1 WHERE id=$2', [nested.id,tenantRoot.id]), /configuration node cycle/);

    const set = await service.setValue(actor, { scope: value.scope, nodeId: value.id, setting: { mode: 'SET', value: false }, expectedNodeVersion: value.version, expectedScopeVersion: 4 });
    assert.deepEqual(set.setting, { mode: 'SET', value: false });
    const clear = await service.clearValue(actor, { scope: value.scope, nodeId: value.id, expectedNodeVersion: set.version, expectedScopeVersion: 5 });
    assert.deepEqual(clear.setting, { mode: 'CLEAR' });
    assert.equal(await service.unsetValue(actor, { scope: value.scope, nodeId: value.id, expectedNodeVersion: clear.version, expectedScopeVersion: 6 }), null);
    await assert.rejects(service.createGroup(actor, { scope: tenantRoot.scope, parentId: null, name: 'stale', orderKey: 'z', expectedScopeVersion: 6 }), /VERSION_CONFLICT/);

    const records = await fixture.pool.query<{ audit_count: number; outbox_count: number; scope_version: number; node_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:tenant:cfg-tenant') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:tenant:cfg-tenant') outbox_count,
      (SELECT version FROM foundation.config_scope WHERE id='TENANT:cfg-tenant') scope_version,
      (SELECT count(*)::int FROM foundation.config_node WHERE scope_id='TENANT:cfg-tenant') node_count`);
    assert.deepEqual(records.rows[0], { audit_count: 6, outbox_count: 6, scope_version: 7, node_count: 2 });
    const events = await fixture.pool.query<{ event_id: string; aggregate_version: number; type: string; audit_event_id: string | null; audit_version: number | null }>(`SELECT o.event_id,o.aggregate_version,o.type,a.event_id audit_event_id,a.aggregate_version audit_version
      FROM foundation.outbox o LEFT JOIN foundation.audit a ON a.event_id=o.event_id
      WHERE o.aggregate_id='config:tenant:cfg-tenant' ORDER BY o.aggregate_version`);
    assert.deepEqual(events.rows.map(event => [event.aggregate_version, event.type]), [
      [2, 'config.node.created'], [3, 'config.node.created'], [4, 'config.node.created'],
      [5, 'config.value.set'], [6, 'config.value.cleared'], [7, 'config.value.unset'],
    ]);
    assert.equal(new Set(events.rows.map(event => event.event_id)).size, 6);
    assert.ok(events.rows.every(event => event.event_id === event.audit_event_id && event.aggregate_version === event.audit_version));
  } finally { await fixture.close(); }
});

test('DELETED VALUE tombstones release their exact scope key for replacement', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES('tombstone-root','PLATFORM',NULL,'GROUP','Root','a','ACTIVE',1)");
    await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting) VALUES('deleted-value','PLATFORM','tombstone-root','VALUE','Old','a','DELETED',1,'ui','theme','{\"mode\":\"SET\",\"value\":\"old\"}')");
    await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting) VALUES('replacement-value','PLATFORM','tombstone-root','VALUE','New','b','ACTIVE',1,'ui','theme','{\"mode\":\"SET\",\"value\":\"new\"}')");
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS count FROM foundation.config_node WHERE scope_id='PLATFORM' AND namespace='ui' AND config_key='theme'")).rows[0]!.count, 2);
  } finally { await fixture.close(); }
});

test('secret-bound VALUE owners cannot be changed into GROUP nodes', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const group = await service.createGroup(actor, {
      scope: { type: 'PLATFORM' }, parentId: null, name: 'secret-owner-root', orderKey: 'a', expectedScopeVersion: 1,
    });
    const value = await service.createValueWithSecretRef(actor, {
      scope: group.scope, parentId: group.id, name: 'secret', orderKey: 'a', namespace: 'auth', key: 'token',
      expectedScopeVersion: 2,
    }, 'secret://vault/type-transition' as never);

    await assert.rejects(fixture.pool.query(`UPDATE foundation.config_node
      SET node_type='GROUP',namespace=NULL,config_key=NULL,setting=NULL,secret_configured=false WHERE id=$1`, [value.id]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
    const owner = await fixture.pool.query<{ node_type: string; secret_configured: boolean }>(
      'SELECT node_type,secret_configured FROM foundation.config_node WHERE id=$1', [value.id]);
    assert.deepEqual(owner.rows[0], { node_type: 'VALUE', secret_configured: true });
  } finally { await fixture.close(); }
});

test('configuration resolution excludes values under any inactive ancestor in a deep parent chain', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('deep-config-tenant',NULL,'Deep','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('deep-config-tenant','deep-config-tenant',0)");
    await fixture.pool.query("INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES('TENANT:deep-config-tenant','TENANT','deep-config-tenant',1)");
    // 模拟历史导入留下的坏数据，验证解析仍会拒绝非ACTIVE祖先链。
    await fixture.pool.query('ALTER TABLE foundation.config_node DISABLE TRIGGER config_node_parent_guard');
    await fixture.pool.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting) VALUES
      ('deep-inactive','TENANT:deep-config-tenant',NULL,'GROUP','inactive','a','INACTIVE',1,NULL,NULL,NULL),
      ('deep-active-1','TENANT:deep-config-tenant','deep-inactive','GROUP','active-1','b','ACTIVE',1,NULL,NULL,NULL),
      ('deep-active-2','TENANT:deep-config-tenant','deep-active-1','GROUP','active-2','c','ACTIVE',1,NULL,NULL,NULL),
      ('deep-value','TENANT:deep-config-tenant','deep-active-2','VALUE','value','d','ACTIVE',1,'ui','deep','{\"mode\":\"SET\",\"value\":\"must-not-resolve\"}')`);
    await fixture.pool.query('ALTER TABLE foundation.config_node ENABLE TRIGGER config_node_parent_guard');
    assert.equal(await makeService(fixture.pool).resolveConfig(actor, 'deep-config-tenant', 'ui', 'deep'), null);
  } finally { await fixture.close(); }
});

test('configuration scope lock serializes stale concurrent writes and failed audit context rolls back node/version', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const outcomes = await Promise.allSettled([
      service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'one', orderKey: 'a', expectedScopeVersion: 1 }),
      service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'two', orderKey: 'b', expectedScopeVersion: 1 }),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(result => result.status === 'rejected' && String(result.reason).includes('VERSION_CONFLICT')).length, 1);

    const before = await fixture.pool.query<{ version: number; count: number }>("SELECT (SELECT version FROM foundation.config_scope WHERE id='PLATFORM') version,(SELECT count(*)::int FROM foundation.config_node WHERE scope_id='PLATFORM') count");
    const broken = makeService(fixture.pool, { now() { throw new Error('injected-clock-failure'); } });
    await assert.rejects(broken.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'rolled back', orderKey: 'c', expectedScopeVersion: before.rows[0]!.version }), /injected-clock-failure/);
    const after = await fixture.pool.query<{ version: number; count: number }>("SELECT (SELECT version FROM foundation.config_scope WHERE id='PLATFORM') version,(SELECT count(*)::int FROM foundation.config_node WHERE scope_id='PLATFORM') count");
    assert.deepEqual(after.rows[0], before.rows[0]);

    await fixture.pool.query(`CREATE FUNCTION foundation.reject_config_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.aggregate_id='config:platform' AND NEW.type='config.node.created' THEN RAISE EXCEPTION 'injected-outbox-failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_config_outbox BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.reject_config_outbox()`);
    await assert.rejects(service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'audit rollback', orderKey: 'd', expectedScopeVersion: before.rows[0]!.version }), /injected-outbox-failure/);
    await fixture.pool.query('DROP TRIGGER reject_config_outbox ON foundation.outbox; DROP FUNCTION foundation.reject_config_outbox()');
    const afterOutboxFailure = await fixture.pool.query<{ version: number; node_count: number; audit_count: number; outbox_count: number }>(`SELECT
      (SELECT version FROM foundation.config_scope WHERE id='PLATFORM') version,
      (SELECT count(*)::int FROM foundation.config_node WHERE scope_id='PLATFORM') node_count,
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:platform') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:platform') outbox_count`);
    assert.deepEqual(afterOutboxFailure.rows[0], { version: before.rows[0]!.version, node_count: before.rows[0]!.count, audit_count: 1, outbox_count: 1 });
  } finally { await fixture.close(); }
});

test('config parent state change serializes with a concurrent active child insert', async () => {
  const fixture = await createPgFixture();
  const inserting = await fixture.pool.connect();
  const deleting = await fixture.pool.connect();
  try {
    await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES('race-parent','PLATFORM',NULL,'GROUP','parent','a','ACTIVE',1)");
    await inserting.query('BEGIN');
    await inserting.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES('race-child','PLATFORM','race-parent','GROUP','child','a','ACTIVE',1)");

    const update = deleting.query("UPDATE foundation.config_node SET state='DELETED' WHERE id='race-parent'").then(
      () => ({ ok: true as const }), error => ({ ok: false as const, error }),
    );
    let settled = false;
    void update.then(() => { settled = true; });
    for (let attempt = 0; attempt < 100 && !settled; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    await inserting.query('COMMIT');
    const result = await update;
    assert.equal(result.ok, false, 'deleting the parent must recheck the child committed while waiting for its row lock');
    if (!result.ok) assert.match(String(result.error), /GROUP nodes with children cannot be deleted/i);
    const rows = await fixture.pool.query<{ parent_state: string; child_state: string }>(`SELECT p.state parent_state,c.state child_state
      FROM foundation.config_node p JOIN foundation.config_node c ON c.parent_id=p.id WHERE p.id='race-parent'`);
    assert.deepEqual(rows.rows[0], { parent_state: 'ACTIVE', child_state: 'ACTIVE' });
  } finally {
    try { await inserting.query('ROLLBACK'); } catch { /* 测试结束时连接可能已提交。 */ }
    inserting.release(); deleting.release(); await fixture.close();
  }
});

test('opposing config reparent operations cannot commit a cycle', async () => {
  const fixture = await createPgFixture();
  const first = await fixture.pool.connect();
  const second = await fixture.pool.connect();
  try {
    await fixture.pool.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES
      ('cycle-race-a','PLATFORM',NULL,'GROUP','A','a','ACTIVE',1),
      ('cycle-race-b','PLATFORM',NULL,'GROUP','B','b','ACTIVE',1)`);
    await Promise.all([first.query('BEGIN'), second.query('BEGIN')]);
    // 模拟第一个事务已进入重挂临界区，第二个必须拒绝，而不是等待到旧快照仍可提交。
    await first.query("SELECT pg_advisory_xact_lock(73004, hashtext('PLATFORM'))");
    const outcomes = await Promise.all([
      first.query("UPDATE foundation.config_node SET parent_id='cycle-race-b' WHERE id='cycle-race-a'").then(
        () => ({ client: first, ok: true as const }), error => ({ client: first, ok: false as const, error }),
      ),
      second.query("UPDATE foundation.config_node SET parent_id='cycle-race-a' WHERE id='cycle-race-b'").then(
        () => ({ client: second, ok: true as const }), error => ({ client: second, ok: false as const, error }),
      ),
    ]);
    for (const outcome of outcomes) await outcome.client.query(outcome.ok ? 'COMMIT' : 'ROLLBACK');
    assert.equal(outcomes.filter(outcome => outcome.ok).length, 1, 'exactly one opposing reparent may commit');
    assert.equal(outcomes.filter(outcome => !outcome.ok).length, 1, 'the concurrent reparent must fail as retryable conflict');
    const rejected = outcomes.find(outcome => !outcome.ok);
    if (rejected && !rejected.ok) assert.equal(rejected.error.code, '40001');
    const rows = await fixture.pool.query<{ id: string; parent_id: string | null }>(
      "SELECT id,parent_id FROM foundation.config_node WHERE id IN ('cycle-race-a','cycle-race-b') ORDER BY id",
    );
    assert.equal(rows.rows.filter(row => row.parent_id !== null).length, 1);
    assert.equal(rows.rows[0]!.parent_id === rows.rows[1]!.id && rows.rows[1]!.parent_id === rows.rows[0]!.id, false);
  } finally {
    try { await first.query('ROLLBACK'); } catch { /* 测试结束时连接可能已回滚。 */ }
    try { await second.query('ROLLBACK'); } catch { /* 测试结束时连接可能已回滚。 */ }
    first.release(); second.release(); await fixture.close();
  }
});

test('inactive VALUE nodes cannot be removed through the repository mutation path', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const root = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const value = await service.createValue(actor, { scope: root.scope, parentId: root.id, name: 'value', orderKey: 'a', namespace: 'state', key: 'value', setting: { mode: 'SET', value: 'before' }, expectedScopeVersion: 2 });
    await fixture.pool.query("UPDATE foundation.config_node SET state='INACTIVE' WHERE id=$1", [value.id]);
    const currentScopeVersion = (await fixture.pool.query<{ version: number }>("SELECT version FROM foundation.config_scope WHERE id='PLATFORM'")).rows[0]!.version;
    assert.equal(currentScopeVersion, 4);
    await assert.rejects(service.unsetValue(actor, { scope: value.scope, nodeId: value.id, expectedNodeVersion: value.version, expectedScopeVersion: currentScopeVersion }), /NOT_FOUND/);
    const internalUow = new PgUnitOfWork(fixture.pool);
    await assert.rejects(internalUow.configNodeTransaction(tx => tx.configNodes.updateValue(value.scope, value.id, { mode: 'SET', value: 'after' }, value.version, currentScopeVersion)), /VERSION_CONFLICT/);
    await assert.rejects(internalUow.configNodeTransaction(tx => tx.configNodes.updateValue(value.scope, value.id, null, value.version, currentScopeVersion)), /VERSION_CONFLICT/);
    const row = await fixture.pool.query<{ state: string; setting: { mode: string; value: string } }>('SELECT state,setting FROM foundation.config_node WHERE id=$1', [value.id]);
    assert.deepEqual(row.rows[0], { state: 'INACTIVE', setting: { mode: 'SET', value: 'before' } });
    assert.equal((await fixture.pool.query("SELECT version FROM foundation.config_scope WHERE id='PLATFORM'")).rows[0]!.version, currentScopeVersion);
  } finally { await fixture.close(); }
});

test('configuration repository rejects malformed persisted ConfigValue shapes', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES('bad-setting-root','PLATFORM',NULL,'GROUP','root','a','ACTIVE',1)");
    await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting) VALUES('bad-setting-value','PLATFORM','bad-setting-root','VALUE','bad','a','ACTIVE',1,'ui','color','{\"mode\":\"OTHER\"}'::jsonb)");
    const uow = new PgUnitOfWork(fixture.pool);
    await assert.rejects(uow.configNodeTransaction(tx => tx.configNodes.list({ type: 'PLATFORM' })), /INVALID_TREE/);
  } finally { await fixture.close(); }
});

test('configuration repository rejects reads of a missing scope instead of returning an empty tree', async () => {
  const fixture = await createPgFixture();
  try {
    const internalUow = new PgUnitOfWork(fixture.pool);
    await assert.rejects(internalUow.configNodeTransaction(tx => tx.configNodes.list({ type: 'TENANT', tenantId: 'missing-scope' })), /NOT_FOUND/);
  } finally { await fixture.close(); }
});

test('configuration repository reads only the requested bounded subtree plus its ancestor chain', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const root = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const requested = await service.createGroup(actor, { scope: root.scope, parentId: root.id, name: 'requested', orderKey: 'a', expectedScopeVersion: 2 });
    const value = await service.createValue(actor, { scope: root.scope, parentId: requested.id, name: 'value', orderKey: 'a', namespace: 'ui', key: 'subtree', setting: { mode: 'SET', value: true }, expectedScopeVersion: 3 });
    const unrelated = await service.createGroup(actor, { scope: root.scope, parentId: root.id, name: 'unrelated', orderKey: 'z', expectedScopeVersion: 4 });
    const uow = new PgUnitOfWork(fixture.pool);
    const listSubtree = async (maxNodes: number) => uow.configNodeTransaction(tx => {
      const repository = tx.configNodes as unknown as { listSubtree?: (scope: ConfigScope, groupId: string, limit: number) => Promise<readonly { readonly id: string }[]> };
      assert.equal(typeof repository.listSubtree, 'function');
      return repository.listSubtree!(root.scope, requested.id, maxNodes);
    });

    const rows = await listSubtree(10);
    assert.deepEqual(rows.map(node => node.id).sort(), [root.id, requested.id, value.id].sort());
    const exactSubtreeLimit = await listSubtree(2);
    assert.deepEqual(exactSubtreeLimit.filter(node => node.id === requested.id || node.id === value.id).map(node => node.id).sort(), [requested.id, value.id].sort());
    await assert.rejects(listSubtree(1), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'TREE_LIMIT_EXCEEDED');
    assert.ok(!rows.some(node => node.id === unrelated.id));
    const serviceRows = await service.listConfigGroup(actor, { scope: root.scope, groupId: requested.id });
    assert.deepEqual(serviceRows.map(node => node.id), [requested.id, value.id]);
  } finally { await fixture.close(); }
});

test('bounded subtree query stops recursive expansion before any subtree sort', async () => {
  const fixture = await createPgFixture();
  try {
    let plan = '';
    const repository = new PgConfigNodeRepository(async (sql, values) => {
      if (sql.includes('WITH RECURSIVE subtree AS')) {
        const explained = await fixture.pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN (FORMAT TEXT) ${sql}`, values);
        plan = explained.rows.map(row => row['QUERY PLAN']).join('\n');
      }
      return fixture.pool.query(sql, values);
    });
    await repository.listSubtree({ type: 'PLATFORM' }, 'missing-group', 2);
    assert.doesNotMatch(plan, /Sort Key: subtree\.depth, subtree\.order_key, subtree\.id/i, 'sorting all recursive rows before LIMIT defeats the subtree bound');
  } finally { await fixture.close(); }
});

test('bounded subtree query detects a persisted cycle without expanding repeated rows to the node limit', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const group = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'cycle-root', orderKey: 'a', expectedScopeVersion: 1 });
    const value = await service.createValue(actor, { scope: group.scope, parentId: group.id, name: 'cycle-value', orderKey: 'a', namespace: 'cycle', key: 'value', setting: { mode: 'SET', value: 'v' }, expectedScopeVersion: 2 });
    await fixture.pool.query('ALTER TABLE foundation.config_node DISABLE TRIGGER config_node_parent_guard');
    await fixture.pool.query('UPDATE foundation.config_node SET parent_id=$1 WHERE id=$2', [value.id, group.id]);
    await fixture.pool.query('ALTER TABLE foundation.config_node ENABLE TRIGGER config_node_parent_guard');
    await assert.rejects(new PgUnitOfWork(fixture.pool).configNodeTransaction(tx => tx.configNodes.listSubtree(group.scope, group.id, 100)), /INVALID_TREE/);
  } finally { await fixture.close(); }
});

test('configuration repository validates VALUE settings before advancing the scope version', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const root = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const invalid = { id: 'invalid-setting', parentId: root.id, scope: root.scope, type: 'VALUE', name: 'bad', orderKey: 'a', state: 'ACTIVE', version: 1,
      namespace: 'ui', key: 'bad', setting: { mode: 'SET', value: undefined } } as never;
    const uow = new PgUnitOfWork(fixture.pool);
    await assert.rejects(uow.configNodeTransaction(tx => tx.configNodes.insert(invalid, 2)),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'INVALID_INPUT');
    assert.equal((await fixture.pool.query("SELECT version FROM foundation.config_scope WHERE id='PLATFORM'")).rows[0]!.version, 2);
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS count FROM foundation.config_node WHERE id='invalid-setting'")).rows[0]!.count, 0);
    const value = await service.createValue(actor, { scope: root.scope, parentId: root.id, name: 'valid', orderKey: 'b', namespace: 'ui', key: 'valid', setting: { mode: 'SET', value: 'before' }, expectedScopeVersion: 2 });
    await assert.rejects(uow.configNodeTransaction(tx => tx.configNodes.updateValue(value.scope, value.id, { mode: 'OTHER' } as never, value.version, 3)),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'INVALID_INPUT');
    assert.equal((await fixture.pool.query("SELECT version FROM foundation.config_scope WHERE id='PLATFORM'")).rows[0]!.version, 3);
    assert.deepEqual((await fixture.pool.query('SELECT setting FROM foundation.config_node WHERE id=$1', [value.id])).rows[0]!.setting, { mode: 'SET', value: 'before' });
  } finally { await fixture.close(); }
});

test('configuration node versions advance independently from aggregate scope versions', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const root = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const value = await service.createValue(actor, { scope: root.scope, parentId: root.id, name: 'primary', orderKey: 'a', namespace: 'versioning', key: 'primary', setting: { mode: 'SET', value: 1 }, expectedScopeVersion: 2 });
    await service.createGroup(actor, { scope: root.scope, parentId: null, name: 'unrelated', orderKey: 'b', expectedScopeVersion: 3 });

    const updatedGroup = await service.updateGroup(actor, { scope: root.scope, groupId: root.id, name: 'renamed', expectedNodeVersion: root.version, expectedScopeVersion: 4 });
    const updatedValue = await service.setValue(actor, { scope: value.scope, nodeId: value.id, setting: { mode: 'SET', value: 2 }, expectedNodeVersion: value.version, expectedScopeVersion: 5 });

    assert.equal(updatedGroup.version, root.version + 1);
    assert.equal(updatedValue.version, value.version + 1);
    assert.equal((await fixture.pool.query<{ version: number }>("SELECT version FROM foundation.config_scope WHERE id='PLATFORM'")).rows[0]!.version, 6);
  } finally { await fixture.close(); }
});

test('configuration GROUP metadata updates and soft deletes preserve optimistic versions and reject non-empty deletion', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const scope = { type: 'PLATFORM' } as const;
    const root = await service.createGroup(actor, { scope, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const child = await service.createGroup(actor, { scope, parentId: root.id, name: 'child', orderKey: 'a', expectedScopeVersion: 2 });
    const updated = await service.updateGroup(actor, { scope, groupId: root.id, name: 'renamed', orderKey: 'z', expectedNodeVersion: root.version, expectedScopeVersion: 3 });
    assert.equal(updated.name, 'renamed');
    assert.equal(updated.orderKey, 'z');
    await assert.rejects(service.deleteGroup(actor, { scope, groupId: root.id, expectedNodeVersion: updated.version, expectedScopeVersion: 4 }), /INVALID_TREE/);
    const deletedChild = await service.deleteGroup(actor, { scope, groupId: child.id, expectedNodeVersion: child.version, expectedScopeVersion: 4 });
    assert.equal(deletedChild.state, 'DELETED');
    assert.deepEqual((await service.listConfigGroup(actor, { scope, groupId: root.id })).map(node => node.id), [root.id]);
    await assert.rejects(service.updateGroup(actor, { scope, groupId: root.id, name: 'stale', expectedNodeVersion: root.version, expectedScopeVersion: 5 }), /VERSION_CONFLICT/);
    const deletedRoot = await service.deleteGroup(actor, { scope, groupId: root.id, expectedNodeVersion: updated.version, expectedScopeVersion: 5 });
    assert.equal(deletedRoot.state, 'DELETED');
    const rows = await fixture.pool.query<{ version: number; audit_count: number; outbox_count: number }>(`SELECT
      (SELECT version FROM foundation.config_scope WHERE id='PLATFORM') version,
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:platform') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:platform') outbox_count`);
    assert.deepEqual(rows.rows[0], { version: 6, audit_count: 5, outbox_count: 5 });
  } finally { await fixture.close(); }
});

test('T18 subtree lookup distinguishes prefix-similar group IDs within the same scope', async () => {
  const fixture=await createPgFixture();
  try {
    const scope={type:'PLATFORM'} as const;
    const groupA:ConfigGroupNode={id:'t18-group-a',scope,parentId:null,type:'GROUP',name:'A',orderKey:'a',state:'ACTIVE',version:1};
    const groupAA:ConfigGroupNode={id:'t18-group-aa',scope,parentId:null,type:'GROUP',name:'AA',orderKey:'b',state:'ACTIVE',version:1};
    const valueA:ConfigValueNode={id:'t18-value-a',scope,parentId:groupA.id,type:'VALUE',name:'Value A',orderKey:'a',state:'ACTIVE',
      namespace:'t18',key:'a',setting:{mode:'SET',value:'belongs-to-a'},version:1};
    const valueAA:ConfigValueNode={id:'t18-value-aa',scope,parentId:groupAA.id,type:'VALUE',name:'Value AA',orderKey:'a',state:'ACTIVE',
      namespace:'t18',key:'aa',setting:{mode:'SET',value:'belongs-to-aa'},version:1};
    const uow=new PgUnitOfWork(fixture.pool);
    await uow.configNodeTransaction(async tx=>{
      let scopeVersion=await tx.configNodes.getScopeVersion(scope);
      for(const node of [groupA,groupAA,valueA,valueAA]) scopeVersion=await tx.configNodes.insert(node,scopeVersion);
    });
    const service=makeService(fixture.pool);
    const subtreeA=await service.listConfigGroup(actor,{scope,groupId:groupA.id});
    const subtreeAA=await service.listConfigGroup(actor,{scope,groupId:groupAA.id});
    assert.deepEqual(subtreeA.map(node=>node.id),[groupA.id,valueA.id]);
    assert.deepEqual(subtreeAA.map(node=>node.id),[groupAA.id,valueAA.id]);
    assert.equal(subtreeA.some(node=>node.id===groupAA.id||node.id===valueAA.id),false,
      'the a group query must not match the longer aa group ID or its subtree');
  } finally { await fixture.close(); }
});

test('configuration storage rejects converting a GROUP with children into a VALUE', async () => {
  const fixture = await createPgFixture();
  try {
    const service = makeService(fixture.pool);
    const root = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: root.id, name: 'child', orderKey: 'a', expectedScopeVersion: 2 });
    await assert.rejects(fixture.pool.query("UPDATE foundation.config_node SET node_type='VALUE',namespace='ui',config_key='x',setting='{}'::jsonb WHERE id=$1", [root.id]), /GROUP nodes with children/i);
    await assert.rejects(fixture.pool.query("UPDATE foundation.config_node SET state='DELETED' WHERE id=$1", [root.id]), /GROUP nodes with children cannot be deleted/i);
    assert.deepEqual((await fixture.pool.query('SELECT node_type,state FROM foundation.config_node WHERE id=$1', [root.id])).rows[0], { node_type: 'GROUP', state: 'ACTIVE' });
  } finally { await fixture.close(); }
});

test('configuration database rejects active children under inactive groups and prevents parent deactivation', async () => {
  const fixture = await createPgFixture();
  try {
    const root = await makeService(fixture.pool).createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'inactive-root', orderKey: 'a', expectedScopeVersion: 1 });
    await fixture.pool.query("UPDATE foundation.config_node SET state='INACTIVE' WHERE id=$1", [root.id]);
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting)
      VALUES('active-child','PLATFORM',$1,'VALUE','child','a','ACTIVE',1,'ui','active','{\"mode\":\"SET\",\"value\":true}'::jsonb)`, [root.id]),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');

    const activeRoot = await makeService(fixture.pool).createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'active-root', orderKey: 'b', expectedScopeVersion: 3 });
    await makeService(fixture.pool).createGroup(actor, { scope: activeRoot.scope, parentId: activeRoot.id, name: 'active-child', orderKey: 'a', expectedScopeVersion: 4 });
    await assert.rejects(fixture.pool.query("UPDATE foundation.config_node SET state='INACTIVE' WHERE id=$1", [activeRoot.id]),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  } finally { await fixture.close(); }
});

test('direct config SQL locks scopes before node rows so it cannot deadlock with a service mutation', async () => {
  const fixture = await createPgFixture();
  const serviceClient = await fixture.pool.connect();
  const directClient = await fixture.pool.connect();
  try {
    const root = await makeService(fixture.pool).createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'lock-root', orderKey: 'a', expectedScopeVersion: 1 });
    await serviceClient.query('BEGIN');
    await serviceClient.query("SELECT set_config('foundation.config_service_write','on',true)");
    await serviceClient.query("SELECT id FROM foundation.config_scope WHERE id='PLATFORM' FOR UPDATE");
    const directPid = Number((await directClient.query('SELECT pg_backend_pid() pid')).rows[0]!.pid);
    const directWrite = directClient.query("UPDATE foundation.config_node SET name='direct' WHERE id=$1", [root.id]);
    let isWaitingForScope = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await fixture.pool.query<{ waiting: boolean }>(`SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=$1`, [directPid]);
      if (waiting.rows[0]?.waiting) { isWaitingForScope = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(isWaitingForScope, true, 'direct statement must wait for the scope lock before acquiring node locks');
    await serviceClient.query("UPDATE foundation.config_node SET name='service' WHERE id=$1", [root.id]);
    await serviceClient.query('COMMIT');
    await directWrite;
    assert.equal((await fixture.pool.query('SELECT name FROM foundation.config_node WHERE id=$1', [root.id])).rows[0]!.name, 'direct');
  } catch (error) {
    try { await serviceClient.query('ROLLBACK'); } catch { /* 保留原始失败。 */ }
    throw error;
  } finally {
    serviceClient.release(); directClient.release(); await fixture.close();
  }
});

test('scope version trigger ignores a no-op direct update and bumps on an effective change', async () => {
  const fixture = await createPgFixture();
  try {
    const root = await makeService(fixture.pool).createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'version-root', orderKey: 'a', expectedScopeVersion: 1 });
    const readVersion = async () => Number((await fixture.pool.query("SELECT version FROM foundation.config_scope WHERE id='PLATFORM'")).rows[0]!.version);
    const before = await readVersion();
    await fixture.pool.query('UPDATE foundation.config_node SET name=name WHERE id=$1', [root.id]);
    assert.equal(await readVersion(), before);
    await fixture.pool.query("UPDATE foundation.config_node SET name='changed-directly' WHERE id=$1", [root.id]);
    assert.equal(await readVersion(), before + 1);
  } finally { await fixture.close(); }
});

test('configuration scope listing caps the database result before materializing an oversized scope', async () => {
  let nodeSql = ''; let nodeParameters: unknown[] = [];
  const query = (async (sql: string, parameters?: unknown[]) => {
    if (sql.includes('FROM foundation.config_scope')) return { rows: [{ id: 'PLATFORM', scope_type: 'PLATFORM', tenant_id: null, version: 1 }], rowCount: 1 };
    nodeSql = sql; nodeParameters = parameters ?? [];
    return { rows: Array.from({ length: 10_001 }, () => ({})), rowCount: 10_001 };
  }) as unknown as TransactionQuery;
  const repository = new PgConfigNodeRepository(query);
  await assert.rejects(repository.list({ type: 'PLATFORM' }), /TREE_LIMIT_EXCEEDED/);
  assert.match(nodeSql, /LIMIT \$2/);
  assert.equal(nodeParameters[1], 10_001);
});

test('configuration service facade normalizes malformed constructor inputs', async () => {
  const fixture = await createPgFixture();
  try {
    assert.throws(() => new PgConfigNodeService(null as never, null as never), /INVALID_INPUT/);
    assert.throws(() => new PgConfigNodeService(fixture.pool, { authorization: {} as never, clock: { now: () => 'x' } }), /INVALID_INPUT/);
    assert.throws(() => new PgConfigNodeService(fixture.pool, { authorization: { async checkManagement() {}, async checkPlatform() {} }, clock: {} as never }), /INVALID_INPUT/);
  } finally { await fixture.close(); }
});

test('configuration resolution follows tenant ancestry and returns source node/version across cache hits and writes', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('resolve-grand',NULL,'Grand','ACTIVE','READY','SHARED',1),('resolve-root','resolve-grand','Root','ACTIVE','READY','SHARED',1),('resolve-child','resolve-root','Child','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('resolve-grand','resolve-grand',0),('resolve-root','resolve-root',0),('resolve-child','resolve-child',0),('resolve-grand','resolve-root',1),('resolve-root','resolve-child',1),('resolve-grand','resolve-child',2)");
    const service = makeService(fixture.pool);
    const platformGroup = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'platform', orderKey: 'a', expectedScopeVersion: 1 });
    await service.createValue(actor, { scope: platformGroup.scope, parentId: platformGroup.id, name: 'theme', orderKey: 'a', namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'platform' }, expectedScopeVersion: 2 });
    const platformOnlyValue = await service.createValue(actor, { scope: platformGroup.scope, parentId: platformGroup.id, name: 'platform-only', orderKey: 'b', namespace: 'ui', key: 'platform-only', setting: { mode: 'SET', value: 'platform' }, expectedScopeVersion: 3 });
    const grandGroup = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'resolve-grand' }, parentId: null, name: 'grand', orderKey: 'a', expectedScopeVersion: 1 });
    const grandValue = await service.createValue(actor, { scope: grandGroup.scope, parentId: grandGroup.id, name: 'theme', orderKey: 'a', namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'grand' }, expectedScopeVersion: 2 });
    const rootGroup = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'resolve-root' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const rootValue = await service.createValue(actor, { scope: rootGroup.scope, parentId: rootGroup.id, name: 'theme', orderKey: 'a', namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'parent' }, expectedScopeVersion: 2 });
    const childGroup = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'resolve-child' }, parentId: null, name: 'child', orderKey: 'a', expectedScopeVersion: 1 });
    const childValue = await service.createValue(actor, { scope: childGroup.scope, parentId: childGroup.id, name: 'theme', orderKey: 'a', namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'child' }, expectedScopeVersion: 2 });
    const own = await service.resolveConfig(actor, 'resolve-child', 'ui', 'theme');
    assert.deepEqual(own, { originNodeId: childValue.id, namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'child' }, sourceTenantId: 'resolve-child', inheritancePath: ['resolve-child'], version: childValue.version });
    assert.deepEqual(await service.resolveConfig(actor, 'resolve-child', 'ui', 'platform-only'), { originNodeId: platformOnlyValue.id, namespace: 'ui', key: 'platform-only', setting: { mode: 'SET', value: 'platform' }, sourceTenantId: null, inheritancePath: ['resolve-child', 'resolve-root', 'resolve-grand'], version: platformOnlyValue.version });
    assert.deepEqual(await service.resolveConfig(actor, 'resolve-child', 'ui', 'theme'), own);
    const changedParent = await service.setValue(actor, { scope: rootValue.scope, nodeId: rootValue.id, setting: { mode: 'SET', value: 'parent-v2' }, expectedNodeVersion: rootValue.version, expectedScopeVersion: 3 });
    assert.deepEqual(await service.resolveConfig(actor, 'resolve-child', 'ui', 'theme'), own);
    const cleared = await service.clearValue(actor, { scope: childValue.scope, nodeId: childValue.id, expectedNodeVersion: childValue.version, expectedScopeVersion: 3 });
    assert.deepEqual(await service.resolveConfig(actor, 'resolve-child', 'ui', 'theme'), {
      originNodeId: cleared.id, namespace: 'ui', key: 'theme', setting: { mode: 'CLEAR' }, sourceTenantId: 'resolve-child', inheritancePath: ['resolve-child'], version: cleared.version,
    });
    await service.unsetValue(actor, { scope: childValue.scope, nodeId: childValue.id, expectedNodeVersion: cleared.version, expectedScopeVersion: 4 });
    const inherited = await service.resolveConfig(actor, 'resolve-child', 'ui', 'theme');
    assert.deepEqual(inherited, { originNodeId: changedParent.id, namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'parent-v2' }, sourceTenantId: 'resolve-root', inheritancePath: ['resolve-child', 'resolve-root'], version: changedParent.version });
    const clearedParent = await service.clearValue(actor, { scope: changedParent.scope, nodeId: changedParent.id, expectedNodeVersion: changedParent.version, expectedScopeVersion: 4 });
    assert.equal((await service.resolveConfig(actor, 'resolve-child', 'ui', 'theme'))?.setting?.mode, 'CLEAR');
    await service.unsetValue(actor, { scope: clearedParent.scope, nodeId: clearedParent.id, expectedNodeVersion: clearedParent.version, expectedScopeVersion: 5 });
    const grandInherited = await service.resolveConfig(actor, 'resolve-child', 'ui', 'theme');
    assert.deepEqual(grandInherited, { originNodeId: grandValue.id, namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'grand' }, sourceTenantId: 'resolve-grand', inheritancePath: ['resolve-child', 'resolve-root', 'resolve-grand'], version: grandValue.version });
    assert.deepEqual(await makeService(fixture.pool).resolveConfig(actor, 'resolve-child', 'ui', 'theme'), grandInherited);
    await fixture.pool.query("UPDATE foundation.config_node SET setting='{\"mode\":\"SET\",\"value\":\"direct-sql\"}'::jsonb WHERE id=$1", [grandValue.id]);
    assert.deepEqual((await service.resolveConfig(actor, 'resolve-child', 'ui', 'theme'))?.setting, { mode: 'SET', value: 'direct-sql' });
    assert.equal(await service.resolveConfig(actor, 'resolve-child', 'ui', 'missing'), null);
    let scopeVersion = 5;
    for (const [name, value] of [['nullable', null], ['blank', ''], ['zero', 0], ['false', false]] as const) {
      await service.createValue(actor, { scope: childGroup.scope, parentId: childGroup.id, name, orderKey: name, namespace: 'ui', key: name, setting: { mode: 'SET', value }, expectedScopeVersion: scopeVersion++ });
      assert.deepEqual((await service.resolveConfig(actor, 'resolve-child', 'ui', name))?.setting, { mode: 'SET', value });
    }
    const otherNamespaceValue = await service.createValue(actor, { scope: childGroup.scope, parentId: childGroup.id, name: 'other namespace', orderKey: 'other', namespace: 'other', key: 'theme', setting: { mode: 'SET', value: 'separate' }, expectedScopeVersion: scopeVersion++ });
    assert.equal((await service.resolveConfig(actor, 'resolve-child', 'other', 'theme'))?.originNodeId, otherNamespaceValue.id);
    assert.throws(() => new PgConfigNodeService(fixture.pool, { authorization: { async checkManagement() {}, async checkPlatform() {} }, clock: { now: () => '2026-01-01T00:00:00.000Z' }, maxResolutionCacheEntries: 0 }), /INVALID_INPUT/);
    assert.throws(() => new PgConfigNodeService(fixture.pool, { authorization: { async checkManagement() {}, async checkPlatform() {} }, clock: { now: () => '2026-01-01T00:00:00.000Z' }, maxResolutionCacheEntries: 4097 }), /INVALID_INPUT/);

    const counted = instrumentResolutionValueQueries(fixture.pool);
    const bounded = new PgConfigNodeService(counted.pool, {
      authorization: { async checkManagement() {}, async checkPlatform() {} },
      clock: { now: () => '2026-01-01T00:00:00.000Z' },
      maxResolutionCacheEntries: 2,
    });
    const resolve = (key: string) => bounded.resolveConfig(actor, 'resolve-child', 'ui', key);
    await resolve('theme');
    await resolve('platform-only');
    await resolve('theme'); // 命中后刷新最近使用顺序。
    await resolve('nullable'); // 淘汰最久未使用的platform-only。
    assert.equal(counted.count(), 3);
    await resolve('theme');
    assert.equal(counted.count(), 3, '最近访问的theme仍应命中缓存');
    await resolve('platform-only');
    assert.equal(counted.count(), 4, '最久未访问的platform-only应从数据库重新读取');
    await service.setValue(actor, { scope: platformOnlyValue.scope, nodeId: platformOnlyValue.id, setting: { mode: 'SET', value: 'platform-v2' }, expectedNodeVersion: platformOnlyValue.version, expectedScopeVersion: 4 });
    assert.deepEqual((await bounded.resolveConfig(actor, 'resolve-child', 'ui', 'platform-only'))?.setting, { mode: 'SET', value: 'platform-v2' });
    assert.equal(counted.count(), 5, '平台scope版本变化应使已有tenant cache key失效并重读');
  } finally { await fixture.close(); }
});

test('configuration resolution uses one repeatable-read snapshot when a scope changes during lookup', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('snapshot-tenant',NULL,'Snapshot','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('snapshot-tenant','snapshot-tenant',0)");
    const writer = makeService(fixture.pool);
    const group = await writer.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'snapshot-tenant' }, parentId: null, name: 'settings', orderKey: 'a', expectedScopeVersion: 1 });
    const value = await writer.createValue(actor, { scope: group.scope, parentId: group.id, name: 'mode', orderKey: 'a', namespace: 'ui', key: 'mode', setting: { mode: 'SET', value: 'before' }, expectedScopeVersion: 2 });
    const gated = instrumentResolutionValueQueries(fixture.pool, true);
    const reader = makeService(gated.pool);
    const pendingRead = reader.resolveConfig(actor, 'snapshot-tenant', 'ui', 'mode');
    await gated.firstQuery;
    const updated = await writer.setValue(actor, { scope: value.scope, nodeId: value.id, setting: { mode: 'SET', value: 'after' }, expectedNodeVersion: value.version, expectedScopeVersion: 3 });
    gated.releaseFirstQuery();

    assert.deepEqual((await pendingRead)?.setting, { mode: 'SET', value: 'before' });
    assert.deepEqual((await reader.resolveConfig(actor, 'snapshot-tenant', 'ui', 'mode'))?.setting, { mode: 'SET', value: 'after' });
    assert.equal((await reader.resolveConfig(actor, 'snapshot-tenant', 'ui', 'mode'))?.version, updated.version);
  } finally { await fixture.close(); }
});

test('resolution cache key distinguishes a missing tenant scope from an existing version-one scope', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('scope-cache',NULL,'Scope cache','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('scope-cache','scope-cache',0)");
    const platform = makeService(fixture.pool);
    const root = await platform.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    await platform.createValue(actor, { scope: root.scope, parentId: root.id, name: 'fallback', orderKey: 'a', namespace: 'cache', key: 'theme', setting: { mode: 'SET', value: 'platform' }, expectedScopeVersion: 2 });
    const counted = instrumentResolutionValueQueries(fixture.pool);
    const service = makeService(counted.pool);
    assert.equal((await service.resolveConfig(actor, 'scope-cache', 'cache', 'theme'))?.sourceTenantId, null);
    await fixture.pool.query("INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES('TENANT:scope-cache','TENANT','scope-cache',1)");
    assert.equal((await service.resolveConfig(actor, 'scope-cache', 'cache', 'theme'))?.sourceTenantId, null);
    assert.equal(counted.count(), 2, 'scope presence is part of the generation vector even while both results inherit');
  } finally { await fixture.close(); }
});

test('secretRef binding invalidates config resolution and never returns the binding or setting', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('secret-config-parent',NULL,'Secret config parent','ACTIVE','READY','SHARED',1),('secret-config-tenant','secret-config-parent','Secret config','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('secret-config-parent','secret-config-parent',0),('secret-config-tenant','secret-config-tenant',0),('secret-config-parent','secret-config-tenant',1)");
    const service = makeService(fixture.pool);
    const root = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    await service.createValue(actor, { scope: root.scope, parentId: root.id, name: 'fallback', orderKey: 'a', namespace: 'secrets', key: 'token', setting: { mode: 'SET', value: 'fallback' }, expectedScopeVersion: 2 });
    const parentScope = { type: 'TENANT' as const, tenantId: 'secret-config-parent' };
    const parentGroup = await service.createGroup(actor, { scope: parentScope, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const parentValue = await service.createValue(actor, { scope: parentScope, parentId: parentGroup.id, name: 'token', orderKey: 'a', namespace: 'secrets', key: 'token', setting: { mode: 'SET', value: 'parent-fallback' }, expectedScopeVersion: 2 });
    const group = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'secret-config-tenant' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const ordinary = await service.createValue(actor, { scope: group.scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'secrets', key: 'token', setting: { mode: 'SET', value: 'before' }, expectedScopeVersion: 2 });
    assert.deepEqual((await service.resolveConfig(actor, 'secret-config-tenant', 'secrets', 'token'))?.setting, { mode: 'SET', value: 'before' });
    const value = await service.setValueWithSecretRef(actor, { scope: group.scope, nodeId: ordinary.id, expectedNodeVersion: ordinary.version, expectedScopeVersion: 3,
      secretRef: 'secret://vault/config-token' as never });
    assert.equal(value.version, ordinary.version + 2, 'setting placeholder and creating the binding each advance the owner version');
    assert.equal(await service.getTenantScopeVersion(actor, 'secret-config-tenant'), 5);
    assert.deepEqual(value.setting, { mode: 'SET', value: null });

    const resolved = await service.resolveConfig(actor, 'secret-config-tenant', 'secrets', 'token');
    assert.deepEqual(resolved, {
      originNodeId: value.id, namespace: 'secrets', key: 'token', secretConfigured: true,
      sourceTenantId: 'secret-config-tenant', inheritancePath: ['secret-config-tenant'], version: value.version,
    });
    assert.equal(JSON.stringify(resolved).includes('secret://vault/config-token'), false);
    assert.equal(Object.hasOwn(resolved!, 'setting'), false);

    const rotated = await service.setValueWithSecretRef(actor, { scope: value.scope, nodeId: value.id, expectedNodeVersion: value.version, expectedScopeVersion: 5,
      secretRef: 'secret://vault/config-token-v2' as never });
    assert.equal(rotated.version, value.version + 1);
    assert.equal(await service.getTenantScopeVersion(actor, 'secret-config-tenant'), 6);
    assert.equal((await service.resolveConfig(actor, 'secret-config-tenant', 'secrets', 'token'))?.version, rotated.version);
    assert.equal(JSON.stringify(await service.resolveConfig(actor, 'secret-config-tenant', 'secrets', 'token')).includes('secret://vault/config-token-v2'), false);

    const replaced = await service.patchNode(actor, { scope: value.scope, nodeId: value.id, expectedNodeVersion: rotated.version, expectedScopeVersion: 6,
      change: { setting: { mode: 'SET', value: 'ordinary' } } });
    assert.equal(replaced.version, rotated.version + 2, 'binding removal and value replacement each advance the owner version');
    assert.equal(await service.getTenantScopeVersion(actor, 'secret-config-tenant'), 8);
    assert.equal('secretConfigured' in replaced ? replaced.secretConfigured : undefined, undefined);
    assert.deepEqual((await service.resolveConfig(actor, 'secret-config-tenant', 'secrets', 'token'))?.setting, { mode: 'SET', value: 'ordinary' });
    const clearScopeVersion = await service.getTenantScopeVersion(actor, 'secret-config-tenant');
    const cleared = await service.clearValue(actor, { scope: value.scope, nodeId: value.id,
      expectedNodeVersion: replaced.version, expectedScopeVersion: clearScopeVersion });
    assert.equal(cleared.version, replaced.version + 1);
    assert.equal(await service.getTenantScopeVersion(actor, 'secret-config-tenant'), 9);
    assert.deepEqual(cleared.setting, { mode: 'CLEAR' });
    assert.equal('secretConfigured' in cleared ? cleared.secretConfigured : undefined, undefined);
    assert.equal((await service.resolveConfig(actor, 'secret-config-tenant', 'secrets', 'token'))?.setting?.mode, 'CLEAR');
    assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.secret_binding WHERE owner_kind='CONFIG_NODE' AND owner_id=$1", [value.id])).rowCount, 0);

    const unsetScopeVersion = await service.getTenantScopeVersion(actor, 'secret-config-tenant');
    assert.equal(await service.unsetValue(actor, { scope: value.scope, nodeId: value.id,
      expectedNodeVersion: cleared.version, expectedScopeVersion: unsetScopeVersion }), null);
    assert.equal(await service.getTenantScopeVersion(actor, 'secret-config-tenant'), 10);
    assert.deepEqual((await service.resolveConfig(actor, 'secret-config-tenant', 'secrets', 'token'))?.setting, parentValue.setting);
    assert.equal((await service.resolveConfig(actor, 'secret-config-tenant', 'secrets', 'token'))?.sourceTenantId, 'secret-config-parent');
    const effects = await fixture.pool.query<{ audit_text: string; outbox_payload: string }>(`SELECT a.action || ':' || a.request_id audit_text,o.payload::text outbox_payload
      FROM foundation.audit a JOIN foundation.outbox o ON o.event_id=a.event_id
      WHERE a.aggregate_id='config:tenant:secret-config-tenant'`);
    assert.ok(effects.rows.every(row => !row.audit_text.includes('secret://vault/') && !row.outbox_payload.includes('secret://vault/')));
  } finally { await fixture.close(); }
});

test('SecretRef value update persists and replays its idempotency result', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('secret-idempotency-tenant',NULL,'Secret idempotency','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('secret-idempotency-tenant','secret-idempotency-tenant',0)");
    const service = makeService(fixture.pool);
    const scope = { type: 'TENANT' as const, tenantId: 'secret-idempotency-tenant' };
    const group = await service.createGroup(actor, { scope, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const value = await service.createValue(actor, { scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'auth', key: 'token',
      setting: { mode: 'SET', value: 'before' }, expectedScopeVersion: 2 });
    const command = { scope, nodeId: value.id, expectedNodeVersion: value.version, expectedScopeVersion: 3,
      secretRef: 'secret://vault/secret-idempotency-token' as never };
    const options = { requestId: 'secret-idempotency-request', idempotency: { key: 'secret-idempotency-key', inputHash: 'a'.repeat(64) } };

    const first = await service.setValueWithSecretRef(actor, command, options);
    const effectsBeforeReplay = await fixture.pool.query<{ audit_count: number; outbox_count: number; scope_version: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:tenant:secret-idempotency-tenant') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:tenant:secret-idempotency-tenant') outbox_count,
      (SELECT version::int FROM foundation.config_scope WHERE id='TENANT:secret-idempotency-tenant') scope_version`);
    const replay = await service.setValueWithSecretRef(actor, command, options);

    assert.deepEqual(replay, first);
    assert.equal(await service.getTenantScopeVersion(actor, scope.tenantId), effectsBeforeReplay.rows[0]!.scope_version);
    const effectsAfterReplay = await fixture.pool.query<{ audit_count: number; outbox_count: number; scope_version: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:tenant:secret-idempotency-tenant') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:tenant:secret-idempotency-tenant') outbox_count,
      (SELECT version::int FROM foundation.config_scope WHERE id='TENANT:secret-idempotency-tenant') scope_version`);
    assert.deepEqual(effectsAfterReplay.rows, effectsBeforeReplay.rows, 'replay must not repeat binding, audit, or outbox writes');
    const record = await fixture.pool.query<{ operation: string; state: string; result_ref: string }>(`SELECT operation,state,result_ref FROM foundation.idempotency
      WHERE subject_id=$1 AND scope='config:TENANT:secret-idempotency-tenant' AND key='secret-idempotency-key'`, [actor.subjectId]);
    assert.deepEqual(record.rows, [{ operation: 'node.value.secret.set', state: 'COMPLETE', result_ref: value.id }]);
    await assert.rejects(service.setValueWithSecretRef(actor, command, {
      ...options, idempotency: { ...options.idempotency, inputHash: 'b'.repeat(64) },
    }), /IDEMPOTENCY_CONFLICT/);
  } finally { await fixture.close(); }
});

test('SecretRef rotation and ordinary value replacement race through scope then node CAS', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('secret-race-tenant',NULL,'Secret race','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('secret-race-tenant','secret-race-tenant',0)");
    const service = makeService(fixture.pool);
    const scope = { type: 'TENANT' as const, tenantId: 'secret-race-tenant' };
    const group = await service.createGroup(actor, { scope, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const value = await service.createValue(actor, { scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'auth', key: 'token', setting: { mode: 'SET', value: 'before' }, expectedScopeVersion: 2 });

    const bound = await service.setValueWithSecretRef(actor, { scope, nodeId: value.id, expectedNodeVersion: value.version, expectedScopeVersion: 3, secretRef: 'secret://vault/race-token' as never });
    assert.equal(bound.version, value.version + 2);
    const results = await Promise.allSettled([
      service.setValueWithSecretRef(actor, { scope, nodeId: value.id, expectedNodeVersion: bound.version, expectedScopeVersion: 5, secretRef: 'secret://vault/race-rotated' as never }),
      service.setValue(actor, { scope, nodeId: value.id, expectedNodeVersion: bound.version, expectedScopeVersion: 5, setting: { mode: 'SET', value: 'ordinary-winner' } }),
    ]);
    const winners = results.filter(result => result.status === 'fulfilled');
    const losers = results.filter(result => result.status === 'rejected');
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.match(String((losers[0] as PromiseRejectedResult).reason), /VERSION_CONFLICT/);

    const persisted = await fixture.pool.query<{ version: number; scope_version: number; setting: { mode: string; value: unknown }; secret_configured: boolean; owner_version: number | null }>(`SELECT n.version::int,s.version::int scope_version,n.setting,n.secret_configured,b.owner_version::int
      FROM foundation.config_node n JOIN foundation.config_scope s ON s.id=n.scope_id
      LEFT JOIN foundation.secret_binding b ON b.owner_kind='CONFIG_NODE' AND b.owner_id=n.id AND b.owner_slot='value'
      WHERE n.id=$1`, [value.id]);
    assert.equal(persisted.rowCount, 1);
    if (persisted.rows[0]!.secret_configured) {
      assert.equal(persisted.rows[0]!.version, bound.version + 1);
      assert.equal(persisted.rows[0]!.scope_version, 6);
      assert.deepEqual(persisted.rows[0]!.setting, { mode: 'SET', value: null });
      assert.equal(persisted.rows[0]!.owner_version, persisted.rows[0]!.version);
    } else {
      assert.equal(persisted.rows[0]!.version, bound.version + 2, 'binding removal and value replacement each advance the owner version');
      assert.equal(persisted.rows[0]!.scope_version, 7);
      assert.deepEqual(persisted.rows[0]!.setting, { mode: 'SET', value: 'ordinary-winner' });
      assert.equal(persisted.rows[0]!.owner_version, null);
    }
    const effects = await fixture.pool.query<{ audit_count: number; outbox_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:tenant:secret-race-tenant') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:tenant:secret-race-tenant') outbox_count`);
    assert.deepEqual(effects.rows[0], { audit_count: 4, outbox_count: 4 });
  } finally { await fixture.close(); }
});

test('config page uses bounded PostgreSQL keyset ordering and exposes only secretConfigured', async () => {
  const fixture = await createPgFixture();
  let canRead = false;
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('config-page-tenant',NULL,'Config page','ACTIVE','READY','SHARED',1),('config-page-other',NULL,'Config page other','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('config-page-tenant','config-page-tenant',0),('config-page-other','config-page-other',0)");
    const service = new PgConfigNodeService(fixture.pool, {
      authorization: {
        async checkManagement(_actor, _tenantId, action) { if (action === 'config:read' && !canRead) throw new Error('FORBIDDEN'); },
        async checkPlatform() {},
      },
      clock: { now: () => '2026-01-01T00:00:00.000Z' },
    });
    const scope = { type: 'TENANT' as const, tenantId: 'config-page-tenant' };
    const group = await service.createGroup(actor, { scope, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
    const secret = await service.createValueWithSecretRef(actor, { scope, parentId: group.id, name: 'secret', orderKey: 'a', namespace: 'auth', key: 'token', expectedScopeVersion: 2 }, 'secret://vault/page-token' as never);
    const ordinary = await service.createValue(actor, { scope, parentId: group.id, name: 'color', orderKey: 'b', namespace: 'ui', key: 'color', setting: { mode: 'SET', value: 'blue' }, expectedScopeVersion: await service.getTenantScopeVersion(actor, scope.tenantId) });
    const otherGroup = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'config-page-other' }, parentId: null, name: 'other root', orderKey: 'a', expectedScopeVersion: 1 });
    await service.createValue(actor, { scope: otherGroup.scope, parentId: otherGroup.id, name: 'foreign', orderKey: 'a', namespace: 'ui', key: 'color', setting: { mode: 'SET', value: 'not-blue' }, expectedScopeVersion: 2 });
    await assert.rejects(service.listPage(actor, scope, 1), /FORBIDDEN/);
    canRead = true;
    const first = await service.listPage(actor, scope, 1);
    assert.equal(first.items.length, 1);
    assert.ok(first.nextCursor);
    const second = await service.listPage(actor, scope, 1, first.nextCursor!);
    assert.equal(second.items.length, 1);
    assert.ok(second.nextCursor);
    const third = await service.listPage(actor, scope, 1, second.nextCursor!);
    assert.equal(third.items.length, 1);
    assert.equal(third.nextCursor, null);
    const all = [...first.items, ...second.items, ...third.items];
    assert.deepEqual(all.map(node => node.id), [group.id, secret.id, ordinary.id].sort());
    assert.equal(new Set(all.map(node => node.id)).size, 3);
    const secretPageItem = all.find(node => node.id === secret.id);
    assert.equal(secretPageItem?.type === 'VALUE' ? secretPageItem.secretConfigured : false, true);
    const ordinaryPageItem = all.find(node => node.id === ordinary.id);
    assert.equal(ordinaryPageItem?.type === 'VALUE' && ordinaryPageItem.setting.mode === 'SET' ? ordinaryPageItem.setting.value : undefined, 'blue');
    assert.equal(JSON.stringify(all).includes('secret://vault/page-token'), false);

    const handlers = createTenantConfigApiHandlers(service);
    const response = await handlers.get_api_v1_tenants_tenantId_configs({
      actor, path: { tenantId: 'config-page-tenant' }, query: { limit: 100 }, requestId: 'config-page-request', headers: {},
    } as never);
    const body = response.body as { readonly items: readonly Record<string, unknown>[]; readonly requestId: string };
    const secretDto = body.items.find(item => item.id === secret.id);
    const ordinaryDto = body.items.find(item => item.id === ordinary.id);
    assert.equal(body.requestId, 'config-page-request');
    assert.equal(secretDto?.secretConfigured, true);
    assert.equal(Object.hasOwn(secretDto ?? {}, 'value'), false);
    assert.equal(ordinaryDto?.value, 'blue');
    assert.equal(JSON.stringify(body).includes('secret://vault/page-token'), false);
    await assert.rejects(handlers.get_api_v1_tenants_tenantId_configs({
      actor, path: { tenantId: 'another-config-tenant' }, query: { limit: 1, cursor: first.nextCursor! }, requestId: 'foreign-config-cursor', headers: {},
    } as never), /INVALID_INPUT/);
  } finally { await fixture.close(); }
});

test('effective config API pages tenant, parent, and platform winners in one versioned snapshot', async () => {
  const fixture = await createPgFixture();
  let canRead = true;
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('effective-root',NULL,'Effective root','ACTIVE','READY','SHARED',1),('effective-target','effective-root','Effective target','ACTIVE','READY','SHARED',1),('effective-other',NULL,'Other target','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('effective-root','effective-root',0),('effective-target','effective-target',0),('effective-root','effective-target',1),('effective-other','effective-other',0)");
    const service = new PgConfigNodeService(fixture.pool, {
      authorization: {
        async checkManagement(_actor, _tenantId, action) { if (action === 'config:read' && !canRead) throw new Error('FORBIDDEN'); },
        async checkPlatform() {},
      },
      clock: { now: () => '2026-01-01T00:00:00.000Z' },
    });
    const platform = await service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'platform', orderKey: 'a', expectedScopeVersion: 1 });
    const platformAlpha = await service.createValue(actor, { scope: platform.scope, parentId: platform.id, name: 'alpha', orderKey: 'a', namespace: 'ui', key: 'alpha', setting: { mode: 'SET', value: 'platform-alpha' }, expectedScopeVersion: 2 });
    await service.createValue(actor, { scope: platform.scope, parentId: platform.id, name: 'theme', orderKey: 'b', namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'platform-theme' }, expectedScopeVersion: 3 });
    await service.createValue(actor, { scope: platform.scope, parentId: platform.id, name: 'token', orderKey: 'c', namespace: 'ui', key: 'token', setting: { mode: 'SET', value: 'platform-token' }, expectedScopeVersion: 4 });
    const parent = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'effective-root' }, parentId: null, name: 'parent', orderKey: 'a', expectedScopeVersion: 1 });
    const parentTheme = await service.createValue(actor, { scope: parent.scope, parentId: parent.id, name: 'theme', orderKey: 'a', namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'parent-theme' }, expectedScopeVersion: 2 });
    const parentToken = await service.createValue(actor, { scope: parent.scope, parentId: parent.id, name: 'token', orderKey: 'b', namespace: 'ui', key: 'token', setting: { mode: 'SET', value: 'parent-token' }, expectedScopeVersion: 3 });
    const target = await service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'effective-target' }, parentId: null, name: 'target', orderKey: 'a', expectedScopeVersion: 1 });
    const targetToken = await service.createValueWithSecretRef(actor, { scope: target.scope, parentId: target.id, name: 'token', orderKey: 'a', namespace: 'ui', key: 'token', expectedScopeVersion: 2 }, 'secret://vault/effective-token' as never);

    const handlers = createTenantConfigApiHandlers(service);
    canRead = false;
    await assert.rejects(handlers.get_api_v1_tenants_tenantId_effective_configs({
      actor, path: { tenantId: 'effective-target' }, query: { limit: 2 }, requestId: 'effective-denied', headers: {},
    } as never), /FORBIDDEN/);
    canRead = true;
    const firstResponse = await handlers.get_api_v1_tenants_tenantId_effective_configs({
      actor, path: { tenantId: 'effective-target' }, query: { limit: 2 }, requestId: 'effective-page-request', headers: {},
    } as never);
    const first = firstResponse.body as { readonly items: readonly Record<string, unknown>[]; readonly nextCursor: string; readonly requestId: string };
    assert.equal(first.requestId, 'effective-page-request');
    assert.deepEqual(first.items.map(item => [item.namespace, item.key]), [['ui', 'alpha'], ['ui', 'theme']]);
    assert.equal(first.items[0]?.sourceScope, 'PLATFORM');
    assert.equal(first.items[0]?.sourceTenantId, null);
    assert.equal(first.items[0]?.originNodeId, platformAlpha.id);
    assert.equal(first.items[0]?.configVersion, platformAlpha.version);
    assert.deepEqual(first.items[0]?.inheritancePath, ['effective-target', 'effective-root']);
    assert.equal(first.items[0]?.value, 'platform-alpha');
    assert.equal(first.items[1]?.sourceScope, 'TENANT');
    assert.equal(first.items[1]?.sourceTenantId, 'effective-root');
    assert.equal(first.items[1]?.originNodeId, parentTheme.id);
    assert.equal(first.items[1]?.configVersion, parentTheme.version);
    assert.deepEqual(first.items[1]?.inheritancePath, ['effective-target', 'effective-root']);
    assert.equal(first.items[1]?.value, 'parent-theme');
    assert.ok(first.nextCursor);

    await assert.rejects(handlers.get_api_v1_tenants_tenantId_effective_configs({
      actor, path: { tenantId: 'effective-other' }, query: { limit: 2, cursor: first.nextCursor }, requestId: 'foreign-effective-cursor', headers: {},
    } as never), /INVALID_INPUT/);

    const secondResponse = await handlers.get_api_v1_tenants_tenantId_effective_configs({
      actor, path: { tenantId: 'effective-target' }, query: { limit: 2, cursor: first.nextCursor }, requestId: 'effective-page-request-2', headers: {},
    } as never);
    const second = secondResponse.body as { readonly items: readonly Record<string, unknown>[]; readonly nextCursor: string | null };
    assert.equal(second.items.length, 1);
    assert.equal(second.items[0]?.key, 'token');
    assert.equal(second.items[0]?.mode, 'SET');
    assert.equal(second.items[0]?.sourceScope, 'TENANT');
    assert.equal(second.items[0]?.sourceTenantId, 'effective-target');
    assert.equal(second.items[0]?.originNodeId, targetToken.id);
    assert.equal(second.items[0]?.configVersion, targetToken.version);
    assert.deepEqual(second.items[0]?.inheritancePath, ['effective-target']);
    assert.equal(second.items[0]?.secretConfigured, true);
    assert.equal(Object.hasOwn(second.items[0] ?? {}, 'value'), false);
    assert.equal(JSON.stringify(second).includes('secret://vault/effective-token'), false);
    assert.equal(second.nextCursor, null);
    assert.deepEqual([...first.items, ...second.items].map(item => [item.namespace, item.key]), [
      ['ui', 'alpha'], ['ui', 'theme'], ['ui', 'token'],
    ], 'cross-scope duplicates are resolved once before namespace/key keyset pagination');

    await service.setValue(actor, { scope: parentToken.scope, nodeId: parentToken.id, setting: { mode: 'SET', value: 'changed' }, expectedNodeVersion: parentToken.version, expectedScopeVersion: 4 });
    await assert.rejects(service.listEffectivePage(actor, 'effective-target', 2, first.nextCursor), /VERSION_CONFLICT/);
  } finally { await fixture.close(); }
});

test('config create API persists idempotent groups and binds SecretRef values without exposing the reference', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('config-create-tenant',NULL,'Config create','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('config-create-tenant','config-create-tenant',0)");
    const service = makeService(fixture.pool);
    const handlers = createTenantConfigApiHandlers(service);
    const groupRequest = {
      actor, path:{tenantId:'config-create-tenant'}, requestId:'config-group-create-1', headers:{'Idempotency-Key':'config-group-create-key'},
      body:{type:'GROUP',name:'root',parentId:null,orderKey:'a',expectedVersion:1},
    };
    const createdGroup = await handlers.post_api_v1_tenants_tenantId_configs(groupRequest as never);
    const replayedGroup = await handlers.post_api_v1_tenants_tenantId_configs({ ...groupRequest, requestId:'config-group-create-replay' } as never);
    const groupDto = createdGroup.body as Record<string, unknown>;
    assert.equal(createdGroup.status,201);
    assert.equal(replayedGroup.status,201);
    assert.equal(replayedGroup.body && (replayedGroup.body as Record<string,unknown>).id,groupDto.id);

    await assert.rejects(handlers.post_api_v1_tenants_tenantId_configs({ ...groupRequest,
      body:{...groupRequest.body,name:'different'}, requestId:'config-group-create-conflict' } as never), /IDEMPOTENCY_CONFLICT/);

    const secretRef = 'secret://vault/config-api-token';
    const secretRequest = {
      actor,path:{tenantId:'config-create-tenant'},requestId:'config-secret-create',headers:{'Idempotency-Key':'config-secret-create-key'},
      body:{type:'VALUE',name:'token',parentId:groupDto.id,orderKey:'b',namespace:'auth',key:'token',mode:'SET',secretRef,expectedVersion:2},
    };
    const createdSecret = await handlers.post_api_v1_tenants_tenantId_configs(secretRequest as never);
    const replayedSecret = await handlers.post_api_v1_tenants_tenantId_configs({ ...secretRequest, requestId:'config-secret-replay' } as never);
    const secretDto = createdSecret.body as Record<string,unknown>;
    assert.equal(createdSecret.status,201);
    assert.equal(replayedSecret.status,201);
    assert.equal((replayedSecret.body as Record<string,unknown>).id,secretDto.id);
    await assert.rejects(handlers.post_api_v1_tenants_tenantId_configs({
      ...secretRequest, body:{...secretRequest.body,secretRef:'secret://vault/other-token'}, requestId:'config-secret-conflict',
    } as never), /IDEMPOTENCY_CONFLICT/);
    assert.equal(secretDto.secretConfigured,true);
    assert.equal(Object.hasOwn(secretDto,'value'),false);
    assert.equal(JSON.stringify(secretDto).includes(secretRef),false);
    const secretEffects = await fixture.pool.query<{ node_count: number; binding_count: number; audit_request_id: string; outbox_type: string; outbox_payload: string }>(`SELECT
      (SELECT count(*)::int FROM foundation.config_node WHERE id=$1) node_count,
      (SELECT count(*)::int FROM foundation.secret_binding WHERE owner_kind='CONFIG_NODE' AND owner_id=$1) binding_count,
      a.request_id audit_request_id,o.type outbox_type,o.payload::text outbox_payload
      FROM foundation.audit a JOIN foundation.outbox o ON o.event_id=a.event_id
      WHERE a.aggregate_id='config:tenant:config-create-tenant' AND a.action='config.value.secret.set'`, [secretDto.id]);
    assert.deepEqual(secretEffects.rows.map(({ node_count, binding_count, audit_request_id, outbox_type }) => ({ node_count, binding_count, audit_request_id, outbox_type })), [{
      node_count: 1, binding_count: 1, audit_request_id: 'config-secret-create', outbox_type: 'config.value.secret.set',
    }]);
    assert.deepEqual(JSON.parse(secretEffects.rows[0]!.outbox_payload), { scope: 'config:tenant:config-create-tenant', nodeId: secretDto.id });
    assert.equal(secretEffects.rows[0]?.outbox_payload.includes(secretRef), false);

    const ordinary = await handlers.post_api_v1_tenants_tenantId_configs({
      actor,path:{tenantId:'config-create-tenant'},requestId:'config-value-create',headers:{'Idempotency-Key':'config-value-create-key'},
      body:{type:'VALUE',name:'ordinary',parentId:groupDto.id,orderKey:'c',namespace:'ui',key:'ordinary',mode:'SET',value:'visible'},
    } as never);
    assert.equal(ordinary.status,201);
    assert.equal((ordinary.body as Record<string,unknown>).value,'visible');
  } finally { await fixture.close(); }
});

test('config SecretRef idempotency replay reauthorizes the actor', async () => {
  const fixture = await createPgFixture();
  let allowed = true;
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('config-revoke-tenant',NULL,'Config revoke','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('config-revoke-tenant','config-revoke-tenant',0)");
    const service = new PgConfigNodeService(fixture.pool, {
      authorization: {
        async checkManagement() { if (!allowed) throw new Error('FORBIDDEN'); },
        async checkPlatform() { if (!allowed) throw new Error('FORBIDDEN'); },
      },
      clock: { now: () => '2026-01-01T00:00:00.000Z' },
    });
    const handlers = createTenantConfigApiHandlers(service);
    const group = await handlers.post_api_v1_tenants_tenantId_configs({
      actor, path: { tenantId: 'config-revoke-tenant' }, requestId: 'config-revoke-group', headers: { 'Idempotency-Key': 'config-revoke-group-key' },
      body: { type: 'GROUP', name: 'root', parentId: null, orderKey: 'a', expectedVersion: 1 },
    } as never);
    const request = {
      actor, path: { tenantId: 'config-revoke-tenant' }, requestId: 'config-revoke-create',
      headers: { 'Idempotency-Key': 'config-revoke-key' },
      body: { type: 'VALUE', name: 'token', parentId: (group.body as Record<string, unknown>).id, orderKey: 'a', namespace: 'auth', key: 'token', mode: 'SET', secretRef: 'secret://vault/revoke-token', expectedVersion: 2 },
    };
    const created = await handlers.post_api_v1_tenants_tenantId_configs(request as never);
    assert.equal(created.status, 201);
    allowed = false;
    await assert.rejects(handlers.post_api_v1_tenants_tenantId_configs({ ...request, requestId: 'config-revoke-replay' } as never), /FORBIDDEN/);

    const persisted = await fixture.pool.query<{ node_count: number; binding_count: number; audit_count: number; outbox_count: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.config_node WHERE scope_id='TENANT:config-revoke-tenant') node_count,
      (SELECT count(*)::int FROM foundation.secret_binding WHERE owner_kind='CONFIG_NODE' AND owner_id IN (SELECT id FROM foundation.config_node WHERE scope_id='TENANT:config-revoke-tenant')) binding_count,
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:tenant:config-revoke-tenant') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:tenant:config-revoke-tenant') outbox_count`);
    assert.deepEqual(persisted.rows[0], { node_count: 2, binding_count: 1, audit_count: 2, outbox_count: 2 });
  } finally { await fixture.close(); }
});

test('config SecretRef create rolls back node, binding, idempotency, audit and outbox on outbox failure', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('config-rollback-tenant',NULL,'Config rollback','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('config-rollback-tenant','config-rollback-tenant',0)");
    const service = makeService(fixture.pool);
    const handlers = createTenantConfigApiHandlers(service);
    const group = await handlers.post_api_v1_tenants_tenantId_configs({
      actor, path: { tenantId: 'config-rollback-tenant' }, requestId: 'config-rollback-group', headers: { 'Idempotency-Key': 'config-rollback-group-key' },
      body: { type: 'GROUP', name: 'root', parentId: null, orderKey: 'a', expectedVersion: 1 },
    } as never);
    const before = await fixture.pool.query<{ scope_version: number; node_count: number; binding_count: number; audit_count: number; outbox_count: number }>(`SELECT
      (SELECT version FROM foundation.config_scope WHERE id='TENANT:config-rollback-tenant') scope_version,
      (SELECT count(*)::int FROM foundation.config_node WHERE scope_id='TENANT:config-rollback-tenant') node_count,
      (SELECT count(*)::int FROM foundation.secret_binding WHERE owner_kind='CONFIG_NODE') binding_count,
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:tenant:config-rollback-tenant') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:tenant:config-rollback-tenant') outbox_count`);
    await fixture.pool.query(`CREATE FUNCTION foundation.reject_config_secret_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.aggregate_id='config:tenant:config-rollback-tenant' AND NEW.type='config.value.secret.set' THEN RAISE EXCEPTION 'injected-secret-outbox-failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_config_secret_outbox BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.reject_config_secret_outbox()`);
    const request = {
      actor, path: { tenantId: 'config-rollback-tenant' }, requestId: 'config-rollback-request',
      headers: { 'Idempotency-Key': 'config-rollback-key' },
      body: { type: 'VALUE', name: 'token', parentId: (group.body as Record<string, unknown>).id, orderKey: 'a', namespace: 'auth', key: 'token', mode: 'SET', secretRef: 'secret://vault/rollback-token', expectedVersion: 2 },
    };
    await assert.rejects(handlers.post_api_v1_tenants_tenantId_configs(request as never), /injected-secret-outbox-failure/);
    await fixture.pool.query('DROP TRIGGER reject_config_secret_outbox ON foundation.outbox; DROP FUNCTION foundation.reject_config_secret_outbox()');
    const after = await fixture.pool.query<{ scope_version: number; node_count: number; binding_count: number; audit_count: number; outbox_count: number; idempotency_count: number }>(`SELECT
      (SELECT version FROM foundation.config_scope WHERE id='TENANT:config-rollback-tenant') scope_version,
      (SELECT count(*)::int FROM foundation.config_node WHERE scope_id='TENANT:config-rollback-tenant') node_count,
      (SELECT count(*)::int FROM foundation.secret_binding WHERE owner_kind='CONFIG_NODE') binding_count,
      (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='config:tenant:config-rollback-tenant') audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='config:tenant:config-rollback-tenant') outbox_count,
      (SELECT count(*)::int FROM foundation.idempotency WHERE subject_id=$1 AND key='config-rollback-key') idempotency_count`, [actor.subjectId]);
    assert.deepEqual(after.rows[0], { ...before.rows[0], idempotency_count: 0 });
  } finally { await fixture.close(); }
});

test('config patch API moves and renames groups atomically and rejects hierarchy cycles', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('config-patch-tenant',NULL,'Config patch','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('config-patch-tenant','config-patch-tenant',0)");
    const service = makeService(fixture.pool);
    const first = await service.createGroup(actor,{scope:{type:'TENANT',tenantId:'config-patch-tenant'},parentId:null,name:'first',orderKey:'a',expectedScopeVersion:1});
    const second = await service.createGroup(actor,{scope:first.scope,parentId:null,name:'second',orderKey:'b',expectedScopeVersion:2});
    const child = await service.createGroup(actor,{scope:first.scope,parentId:first.id,name:'child',orderKey:'a',expectedScopeVersion:3});
    const secret = await service.createValueWithSecretRef(actor,{scope:first.scope,parentId:child.id,name:'token',orderKey:'a',namespace:'auth',key:'token',expectedScopeVersion:4},'secret://vault/patch-token' as never);
    const ordinary = await service.createValue(actor,{scope:first.scope,parentId:child.id,name:'theme',orderKey:'b',namespace:'ui',key:'theme',setting:{mode:'SET',value:'before'},expectedScopeVersion:6});
    const handlers = createTenantConfigApiHandlers(service);
    const patched = await handlers.patch_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:'config-patch-tenant',recordId:child.id},requestId:'config-patch-1',headers:{},query:{},
      body:{expectedVersion:1,type:'GROUP',parentId:second.id,name:'renamed',orderKey:'z'},
    } as never);
    assert.equal(patched.status,200);
    assert.deepEqual([((patched.body as Record<string,unknown>).parentId),((patched.body as Record<string,unknown>).name),((patched.body as Record<string,unknown>).version)],[second.id,'renamed',2]);
    await assert.rejects(handlers.patch_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:'config-patch-tenant',recordId:child.id},requestId:'config-patch-stale',headers:{},query:{},
      body:{expectedVersion:1,type:'GROUP',name:'stale'},
    } as never),/VERSION_CONFLICT/);
    await assert.rejects(handlers.patch_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:'config-patch-tenant',recordId:child.id},requestId:'config-patch-wrong-parent',headers:{},query:{},
      body:{expectedVersion:2,type:'GROUP',parentId:ordinary.id},
    } as never),/INVALID_TREE/);
    await assert.rejects(handlers.patch_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:'config-patch-tenant',recordId:second.id},requestId:'config-patch-cycle',headers:{},query:{},
      body:{expectedVersion:1,parentId:child.id},
    } as never),/INVALID_TREE/);
    const patchedValue = await handlers.patch_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:'config-patch-tenant',recordId:ordinary.id},requestId:'config-patch-value',headers:{},query:{},
      body:{expectedVersion:1,type:'VALUE',mode:'SET',value:'after'},
    } as never);
    assert.equal(patchedValue.status,200);
    assert.equal((patchedValue.body as Record<string,unknown>).value,'after');
    const patchedSecret = await handlers.patch_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:'config-patch-tenant',recordId:secret.id},requestId:'config-patch-secret',headers:{},query:{},
      body:{expectedVersion:secret.version,type:'VALUE',mode:'SET',secretRef:'secret://vault/patch-token-v2'},
    } as never);
    const secretDto = patchedSecret.body as Record<string,unknown>;
    assert.equal(patchedSecret.status,200);
    assert.equal(secretDto.secretConfigured,true);
    assert.equal(Object.hasOwn(secretDto,'value'),false);
    assert.equal(JSON.stringify(secretDto).includes('secret://vault/'),false);
    const persistedSecret = await fixture.pool.query<{ version:number; scope_version:number; owner_version:number; secret_ref:string; audit_request_id:string; outbox_type:string }>(`SELECT n.version::int,s.version::int scope_version,b.owner_version::int,b.secret_ref,
      (SELECT request_id FROM foundation.audit WHERE aggregate_id='config:tenant:config-patch-tenant' AND action='config.node.update' AND request_id='config-patch-secret') audit_request_id,
      (SELECT type FROM foundation.outbox WHERE aggregate_id='config:tenant:config-patch-tenant' AND type='config.node.updated' AND event_id=(SELECT event_id FROM foundation.audit WHERE request_id='config-patch-secret')) outbox_type
      FROM foundation.config_node n JOIN foundation.config_scope s ON s.id=n.scope_id
      JOIN foundation.secret_binding b ON b.owner_kind='CONFIG_NODE' AND b.owner_id=n.id AND b.owner_slot='value' WHERE n.id=$1`,[secret.id]);
    assert.equal(persistedSecret.rows[0]?.version,secret.version+2);
    assert.equal(persistedSecret.rows[0]?.scope_version,11);
    assert.equal(persistedSecret.rows[0]?.owner_version,persistedSecret.rows[0]?.version);
    assert.equal(persistedSecret.rows[0]?.secret_ref,'secret://vault/patch-token-v2');
    assert.equal(persistedSecret.rows[0]?.audit_request_id,'config-patch-secret');
    assert.equal(persistedSecret.rows[0]?.outbox_type,'config.node.updated');
  } finally { await fixture.close(); }
});

test('config delete API enforces If-Match and removes SecretRef values without exposing references', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('config-delete-tenant',NULL,'Config delete','ACTIVE','READY','SHARED',1)");
    await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('config-delete-tenant','config-delete-tenant',0)");
    const service = makeService(fixture.pool);
    const scope = {type:'TENANT' as const,tenantId:'config-delete-tenant'};
    const group = await service.createGroup(actor,{scope,parentId:null,name:'root',orderKey:'a',expectedScopeVersion:1});
    const secret = await service.createValueWithSecretRef(actor,{scope,parentId:group.id,name:'token',orderKey:'a',namespace:'auth',key:'token',expectedScopeVersion:2},'secret://vault/delete-token' as never);
    const emptyGroup = await service.createGroup(actor,{scope,parentId:group.id,name:'empty',orderKey:'b',expectedScopeVersion:4});
    const ordinary = await service.createValue(actor,{scope,parentId:group.id,name:'theme',orderKey:'c',namespace:'ui',key:'theme',setting:{mode:'SET',value:'ordinary'},expectedScopeVersion:5});
    const handlers = createTenantConfigApiHandlers(service);
    const operation = tenantApiOperationById.get('delete_api_v1_tenants_tenantId_configs_recordId_');
    assert.ok(operation);
    const responseSchema = tenantApiResponseSchema(operation, 200);
    assert.ok(responseSchema);
    await assert.rejects(handlers.delete_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:scope.tenantId,recordId:secret.id},requestId:'delete-weak-etag',headers:{'If-Match':'W/"2"'},query:{},
    } as never),/INVALID_INPUT/);
    await assert.rejects(handlers.delete_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:scope.tenantId,recordId:secret.id},requestId:'delete-stale',headers:{'If-Match':'"1"'},query:{},
    } as never),/VERSION_CONFLICT/);
    await assert.rejects(handlers.delete_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:scope.tenantId,recordId:group.id},requestId:'delete-nonempty-group',headers:{'If-Match':`"${group.version}"`},query:{},
    } as never),/INVALID_TREE/);
    const deletedOrdinary = await handlers.delete_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:scope.tenantId,recordId:ordinary.id},requestId:'delete-ordinary',headers:{'If-Match':`"${ordinary.version}"`},query:{},
    } as never);
    assert.deepEqual(deletedOrdinary.body,{id:ordinary.id,deleted:true,requestId:'delete-ordinary'});
    assert.equal(responseSchema.safeParse(deletedOrdinary.body).success,true,'the live VALUE DTO must satisfy the published response contract');
    const deleted = await handlers.delete_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:scope.tenantId,recordId:secret.id},requestId:'delete-secret',headers:{'If-Match':`"${secret.version}"`},query:{},
    } as never);
    const dto = deleted.body as Record<string,unknown>;
    assert.equal(deleted.status,200);
    assert.deepEqual(dto,{id:secret.id,deleted:true,requestId:'delete-secret'});
    assert.equal(JSON.stringify(dto).includes('secret://vault/delete-token'),false);
    const binding = await fixture.pool.query("SELECT 1 FROM foundation.secret_binding WHERE owner_kind='CONFIG_NODE' AND owner_id=$1",[secret.id]);
    assert.equal(binding.rowCount,0);
    const deletedEmptyGroup = await handlers.delete_api_v1_tenants_tenantId_configs_recordId_({
      actor,path:{tenantId:scope.tenantId,recordId:emptyGroup.id},requestId:'delete-empty-group',headers:{'If-Match':`"${emptyGroup.version}"`},query:{},
    } as never);
    assert.deepEqual(deletedEmptyGroup.body,{id:emptyGroup.id,version:2,state:'DELETED',type:'GROUP',parentId:group.id,name:'empty',orderKey:'b',secretConfigured:false});
    assert.equal(responseSchema.safeParse(deletedEmptyGroup.body).success,true,'the live GROUP DTO must satisfy the published response contract');
    const persisted = await fixture.pool.query<{ordinary_count:number;secret_count:number;empty_group_state:string;ordinary_audit:string;secret_audit:string;empty_group_audit:string}>(`SELECT
      (SELECT count(*)::int FROM foundation.config_node WHERE id=$1) ordinary_count,
      (SELECT count(*)::int FROM foundation.config_node WHERE id=$2) secret_count,
      (SELECT state FROM foundation.config_node WHERE id=$3) empty_group_state,
      (SELECT request_id FROM foundation.audit WHERE request_id='delete-ordinary') ordinary_audit,
      (SELECT request_id FROM foundation.audit WHERE request_id='delete-secret') secret_audit,
      (SELECT request_id FROM foundation.audit WHERE request_id='delete-empty-group') empty_group_audit`,[ordinary.id,secret.id,emptyGroup.id]);
    assert.deepEqual(persisted.rows[0],{ordinary_count:0,secret_count:0,empty_group_state:'DELETED',ordinary_audit:'delete-ordinary',secret_audit:'delete-secret',empty_group_audit:'delete-empty-group'});
  } finally { await fixture.close(); }
});
