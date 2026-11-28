import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { PgDataEffectReconciler } from '../../packages/tenant-postgres/src/data-effect-reconciler.js';
import { runScopedTransaction } from '../../packages/tenant-postgres/src/data-scope.js';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { Pool } from 'pg';
import { PgScopedDataService } from '../../packages/tenant-postgres/src/scoped-data-service.js';
import { PgRoutePublisher } from '../../packages/tenant-postgres/src/route-publisher.js';
import { resolveRoute } from '../../packages/tenant-postgres/src/route-resolver.js';
import { PgScopedDataService as PackagedDataService, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import { PgBusinessPermitService } from '../../packages/tenant-postgres/src/business-permit.js';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { requireRouteHandle } from '../../packages/tenant-postgres/src/route-handle.js';
import { createPgFixture } from './fixture.js';

test('migration 025 preserves route-version effects that predate route identity columns', async () => {
  const fixture = await createPgFixture('025-effect-route-identity.sql');
  try {
    await fixture.pool.query(`INSERT INTO foundation.security_effect(
      id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,
      route_version,ancestor_ids,grant_ids,backend_pid,state
    ) VALUES('00000000-0000-4000-8000-000000000025','legacy-actor','legacy-session','legacy-tenant','orders','read',
      'READ',1,1,7,ARRAY['legacy-tenant'],ARRAY[]::text[],pg_backend_pid(),'UNKNOWN')`);
    const migration = readFileSync('packages/tenant-postgres/migrations/025-effect-route-identity.sql', 'utf8');
    await assert.doesNotReject(fixture.pool.query(migration));
    const saved = await fixture.pool.query<{ route_version: number; route_id: string | null; route_source_id: string | null }>(
      'SELECT route_version,route_id,route_source_id FROM foundation.security_effect WHERE id=$1',
      ['00000000-0000-4000-8000-000000000025']);
    assert.deepEqual(saved.rows[0], { route_version: 7, route_id: null, route_source_id: null });
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.security_effect(
      id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,
      route_version,ancestor_ids,grant_ids,backend_pid,state
    ) VALUES('00000000-0000-4000-8000-000000000026','new-actor','new-session','new-tenant','orders','read',
      'READ',1,1,8,ARRAY['new-tenant'],ARRAY[]::text[],pg_backend_pid(),'UNKNOWN')`), { code: '23514' });
  } finally {
    await fixture.close();
  }
});

test('runtime route resolves only the published exact tenant/module/alias and current version', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query(`
      INSERT INTO foundation.tenant (id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES ('tenant-a','A','ACTIVE','READY','SHARED',1), ('tenant-b','B','ACTIVE','READY','DEDICATED',1);
      INSERT INTO foundation.registry_node (category,id,name,order_key,state,version,code,service_name)
      VALUES ('MODULE','orders','orders','orders','ACTIVE',1,'orders','orders');
      INSERT INTO foundation.registry_node (category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
      VALUES ('DATASOURCE','source-a','SOURCE','source-a','source-a','ACTIVE',1,'postgres',true);
      INSERT INTO foundation.datasource_binding (id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
      VALUES ('binding-a','tenant-a','orders','primary','source-a','TENANT_FIRST',true,'ACTIVE',1);
    `);
    const key = { tenantId: 'tenant-a', moduleId: 'orders', alias: 'primary' };
    await assert.rejects(resolveRoute(fixture.pool.query.bind(fixture.pool), key), /ROUTE_NOT_CONFIGURED/);
    const query = fixture.pool.query.bind(fixture.pool);
    await assert.rejects(resolveRoute(query, null as never), /INVALID_INPUT/);
    const identities = new PgSessionIdentityAdapter(fixture.pool);
    await identities.registerSubject('route-subject');
    const credential = await identities.issueSession('route-subject', 60_000);
    const actor = await new TenantContextFactory(identities, { async assertCanSelect() {} })
      .create(credential, 'tenant-a');
    await fixture.pool.query(`
      INSERT INTO foundation.tenant_closure (ancestor_id,descendant_id,depth) VALUES ('tenant-a','tenant-a',0);
      INSERT INTO foundation.membership (tenant_id,subject_id,state,version) VALUES ('tenant-a','route-subject','ACTIVE',1);
      INSERT INTO foundation.access_grant
        (id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by)
      VALUES ('route-grant','route-subject','tenant-a','orders',ARRAY['read','write'],false,now()-interval '1 minute',
        now()+interval '1 minute','ACTIVE',1,'route-subject');
    `);
    const publisher = new PgRoutePublisher(fixture.pool);
    await assert.rejects(publisher.publish(actor, null as never), /INVALID_INPUT/);
    await assert.rejects(publisher.publish(actor, key), /FORBIDDEN/);
    await fixture.pool.query(`
      INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
      VALUES ('route-admin','route-subject','PLATFORM',ARRAY['module-route:manage'],false,'ACTIVE',1)
    `);
    let revalidationCalls = 0;
    const revokedPublisher = new PgRoutePublisher(fixture.pool, { identityRevalidator: async () => {
      revalidationCalls++;
      throw new Error('IDENTITY_REVOKED');
    } });
    await assert.rejects(revokedPublisher.publish(actor, key), /IDENTITY_REVOKED/);
    assert.equal(revalidationCalls, 1, 'route publication must revalidate the trusted actor against the host identity source');
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.data_route')).rows[0]?.count, 0,
      'revoked identity must fail before persisting a route');
    const published = await publisher.publish(actor, key);
    assert.deepEqual(await resolveRoute(query, { ...key, expectedVersion: 1 }), published);
    assert.equal(published.sourceId, 'source-a');
    await assert.rejects(publisher.publish(actor, key), /VERSION_CONFLICT/);
    await assert.rejects(resolveRoute(query, { ...key, expectedVersion: 2 }), /VERSION_CONFLICT/);
    await assert.rejects(resolveRoute(query, { ...key, tenantId: 'tenant-b' }), /ROUTE_NOT_CONFIGURED/);
    await assert.rejects(resolveRoute(query, { ...key, alias: 'missing' }), /ROUTE_NOT_CONFIGURED/);
    const permits = new PgBusinessPermitService(fixture.pool);
    const scope = { targetTenantId: 'tenant-a', resource: 'orders', action: 'read' };
    const route = { moduleId: 'orders', alias: 'primary', expectedVersion: 1 };
    await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => assert.fail('stale version ran'),
      { route: { ...route, expectedVersion: 2 } }), /VERSION_CONFLICT/);
    const permit = await permits.runAuthorizedOperation(actor, scope, 'READ', async current => {
      assert.ok(current.routeHandle);
      assert.equal(requireRouteHandle(current, current.routeHandle, 'tenant-a', 1).sourceId, 'source-a');
      return current;
    }, { route });
    assert.ok(permit.routeHandle);
    assert.throws(() => requireRouteHandle(permit, permit.routeHandle!, 'tenant-a', 1), /INVALID_LEASE/);
    assert.throws(() => requireRouteHandle(permit, null as never, 'tenant-a', 1), /INVALID_LEASE/);
    assert.throws(() => requireRouteHandle(permit, 'forged' as never, 'tenant-a', 1), /INVALID_LEASE/);
    assert.deepEqual((await fixture.pool.query(
      'SELECT route_id, route_source_id, route_version FROM foundation.security_effect WHERE id=$1', [permit.effectId],
    )).rows[0], { route_id: published.routeId, route_source_id: 'source-a', route_version: 1 });
    await assert.rejects(query(
      'UPDATE foundation.security_effect SET route_id=NULL,route_source_id=NULL WHERE id=$1', [permit.effectId],
    ), error => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514'
      && 'message' in error && typeof error.message === 'string' && error.message.includes('route identity must be complete'));
    const appRole = 'data_' + fixture.pool.options.database;
    const evidenceRole = appRole + '_evidence';
    await fixture.pool.query(`CREATE ROLE ${appRole} LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE ${evidenceRole} LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE TABLE public.route_effect_probe(tenant_id text NOT NULL, id text PRIMARY KEY);
      ALTER TABLE public.route_effect_probe ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.route_effect_probe FORCE ROW LEVEL SECURITY;
      CREATE POLICY route_effect_probe_scope ON public.route_effect_probe
        USING (tenant_id=NULLIF(current_setting('foundation.tenant_id',true),''))
        WITH CHECK (tenant_id=NULLIF(current_setting('foundation.tenant_id',true),''));
      GRANT INSERT ON public.route_effect_probe TO ${appRole}`);
    const evidencePool = new Pool({ ...fixture.pool.options, user: evidenceRole, max: 1 });
    let opened = 0;
    const data = new PgScopedDataService(fixture.pool, {
      createPool: resolved => {
        assert.equal(resolved.sourceId, 'source-a');
        opened++;
        return new Pool({ ...fixture.pool.options, user: appRole });
      },
    });
    try {
      await assert.rejects(data.runScopedTransaction(actor, scope, 'READ', { ...route, expectedVersion: 2 },
        async () => assert.fail('stale route ran')), /VERSION_CONFLICT/);
      assert.equal(opened, 0);
      const result = await data.runScopedTransaction(actor, scope, 'READ', route,
        async query => (await query("SELECT current_setting('foundation.tenant_id') AS tenant")).rows);
      assert.deepEqual(result, [{ tenant: 'tenant-a' }]);
      assert.equal(opened, 1);
      await fixture.pool.query(readFileSync('packages/tenant-postgres/migrations/data-plane/001-effect-commit.sql', 'utf8'));
      await fixture.pool.query(`GRANT USAGE ON SCHEMA foundation_data TO ${appRole};
        GRANT INSERT ON foundation_data.effect_commit TO ${appRole}`);
      const writeScope = { ...scope, action: 'write' };
      await data.runScopedTransaction(actor, writeScope, 'WRITE', route, async query => {
        await query("INSERT INTO public.route_effect_probe(tenant_id,id) VALUES('tenant-a','effect-backed-write'); SELECT 1");
      });
      const scopedAppPool = new Pool({ ...fixture.pool.options, user: appRole });
      try {
        await assert.rejects(runScopedTransaction(scopedAppPool, 'tenant-a', 'WRITE', new AbortController().signal,
          async scopedQuery => {
            await scopedQuery("INSERT INTO public.route_effect_probe(tenant_id,id) VALUES('tenant-a','unrecovered-error-write')");
            await assert.rejects(scopedQuery("INSERT INTO public.route_effect_probe(tenant_id,id) VALUES('tenant-a','unrecovered-error-write')"),
              /duplicate key/i);
            return 'callback returned despite an aborted PostgreSQL transaction';
          }), /duplicate key/i);
      } finally {
        await scopedAppPool.end();
      }
      assert.equal((await query("SELECT count(*)::int AS count FROM public.route_effect_probe WHERE id='unrecovered-error-write'")).rows[0]?.count, 0);
      const committed = (await query("SELECT id FROM foundation.security_effect WHERE kind='WRITE' AND state='SUCCEEDED'")).rows[0]?.id;
      assert.ok(committed);
      await query("UPDATE foundation.security_effect SET state='UNKNOWN' WHERE id=$1", [committed]);
      const reconciler = new PgDataEffectReconciler(fixture.pool, target => {
        assert.deepEqual(target, { routeId: published.routeId, sourceId: 'source-a', version: 1, tenantId: 'tenant-a' });
        assert.throws(() => Object.assign(target, { routeId: 'attacker-route' }), TypeError);
        return evidencePool;
      }, { validateEvidencePool: (pool, target) => pool === evidencePool && target.routeId === published.routeId
        && target.sourceId === 'source-a' && target.version === 1 && target.tenantId === 'tenant-a'
        && (() => { assert.throws(() => Object.assign(target, { tenantId: 'attacker-tenant' }), TypeError); return true; })() });
      await query("UPDATE foundation.security_effect SET route_source_id='source-corrupt' WHERE id=$1", [committed]);
      let invalidRoutePoolRequested = false;
      const shouldNeverReachEvidencePool = { async connect() { throw new Error('invalid route reached evidence pool'); } } as unknown as Pool;
      const rejectCorruptRoute = new PgDataEffectReconciler(fixture.pool, () => {
        invalidRoutePoolRequested = true;
        return shouldNeverReachEvidencePool;
      }, { validateEvidencePool: pool => pool === shouldNeverReachEvidencePool });
      await assert.rejects(rejectCorruptRoute.reconcile(actor, committed), { code: 'INVALID_INPUT' });
      assert.equal(invalidRoutePoolRequested, false);
      await query("UPDATE foundation.security_effect SET route_source_id='source-a' WHERE id=$1", [committed]);
      await query("UPDATE foundation.security_effect SET route_version=2 WHERE id=$1", [committed]);
      await assert.rejects(rejectCorruptRoute.reconcile(actor, committed), { code: 'INVALID_INPUT' });
      await query("UPDATE foundation.security_effect SET route_version=1 WHERE id=$1", [committed]);
      await query(`INSERT INTO foundation.security_effect
        (id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,
         route_version,ancestor_ids,grant_ids,backend_pid,state)
        VALUES ($1,'route-subject','route-session','tenant-a','orders','write','WRITE',1,1,NULL,
          ARRAY['tenant-a'],ARRAY['route-grant'],pg_backend_pid(),$2)`,
      ['00000000-0000-4000-8000-000000000001', 'SUCCEEDED']);
      assert.equal(await reconciler.reconcile(actor, '00000000-0000-4000-8000-000000000001'), 'SUCCEEDED');
      await query(`INSERT INTO foundation.security_effect
        (id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,
         route_version,ancestor_ids,grant_ids,backend_pid,state)
        VALUES ($1,'route-subject','route-session','tenant-a','orders','write','WRITE',1,1,NULL,
          ARRAY['tenant-a'],ARRAY['route-grant'],pg_backend_pid(),'STARTED')`,
      ['00000000-0000-4000-8000-000000000002']);
      assert.equal(await reconciler.reconcile(actor, '00000000-0000-4000-8000-000000000002'), 'UNKNOWN');
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1',
        ['00000000-0000-4000-8000-000000000002'])).rows[0]?.state, 'UNKNOWN');
      await assert.rejects(reconciler.reconcile(actor, committed), /permission denied/);
      await fixture.pool.query(`GRANT USAGE ON SCHEMA foundation_data TO ${evidenceRole};
        GRANT SELECT ON foundation_data.effect_commit TO ${evidenceRole}`);
      assert.equal((await evidencePool.query('SELECT effect_id FROM foundation_data.effect_commit')).rowCount, 0);
      await assert.rejects(evidencePool.query(
        "INSERT INTO foundation_data.effect_commit (effect_id,tenant_id) VALUES ('forbidden','tenant-a')",
      ), /permission denied/);
      await query("UPDATE foundation_data.effect_commit SET route_version=2 WHERE effect_id=$1", [committed]);
      assert.equal(await reconciler.reconcile(actor, committed), 'UNKNOWN');
      await query("UPDATE foundation_data.effect_commit SET route_version=1 WHERE effect_id=$1", [committed]);
      await query("UPDATE foundation.security_effect SET state='UNKNOWN' WHERE id=$1", [committed]);
      await query('UPDATE foundation.data_route SET version=2 WHERE id=$1', [published.routeId]);
      assert.equal(await reconciler.reconcile(actor, committed), 'SUCCEEDED');
      await query('UPDATE foundation.data_route SET version=1 WHERE id=$1', [published.routeId]);
      assert.equal(await reconciler.reconcile(actor, committed), 'SUCCEEDED');
      await assert.rejects(data.runScopedTransaction(actor, writeScope, 'WRITE', route, async () => {
        throw new Error('rollback requested');
      }), /rollback requested/);
      const rolledBack = (await query("SELECT id FROM foundation.security_effect WHERE kind='WRITE' AND state='UNKNOWN' AND route_id IS NOT NULL")).rows[0]?.id;
      assert.ok(rolledBack);
      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      assert.equal(await reconciler.reconcile(actor, rolledBack), 'UNKNOWN');
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'UNKNOWN');

      // 若另一路径在最终conditional UPDATE前已完成同一终态，零行更新后应重读并返回该终态。
      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      const raceEvidencePool = {
        async connect() {
          return Object.assign(new EventEmitter(), {
            async query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
              if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
              if (sql.includes('FROM foundation_data.effect_commit')) return { rows: [{}], rowCount: 1 };
              return { rows: [], rowCount: 1, command: sql };
            },
            release() {},
          });
        },
      } as unknown as Pool;
      const raceControlPool = {
        async connect() {
          const client = await fixture.pool.connect();
          const originalQuery = client.query.bind(client) as (sql: string, values?: unknown[]) => Promise<unknown>;
          let terminalStateInjected = false;
          return new Proxy(client, {
            get(target, property) {
              if (property === 'query') return async (sql: string, values?: unknown[]) => {
                if (!terminalStateInjected && sql.startsWith("UPDATE foundation.security_effect SET state='SUCCEEDED'")) {
                  terminalStateInjected = true;
                  await query("UPDATE foundation.security_effect SET state='SUCCEEDED' WHERE id=$1", [rolledBack]);
                }
                return originalQuery(sql, values);
              };
              const value: unknown = Reflect.get(target, property, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      } as unknown as Pool;
      assert.equal(await new PgDataEffectReconciler(raceControlPool, () => raceEvidencePool,
        { validateEvidencePool: pool => pool === raceEvidencePool }).reconcile(actor, rolledBack), 'SUCCEEDED');
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'SUCCEEDED');

      // 证据库事务慢时，不应继续占用控制面的全局排他锁。
      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      let evidenceStarted!: () => void;
      let releaseEvidence!: () => void;
      const startedEvidence = new Promise<void>(resolve => { evidenceStarted = resolve; });
      const blockedEvidence = new Promise<void>(resolve => { releaseEvidence = resolve; });
      const delayedEvidencePool = {
        async connect() {
          const client = Object.assign(new EventEmitter(), {
            async query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
              if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
              if (sql.includes('FROM foundation_data.effect_commit')) {
                evidenceStarted();
                await blockedEvidence;
                return { rows: [], rowCount: 0 };
              }
              return { rows: [], rowCount: 1, command: sql === 'COMMIT' ? 'COMMIT' : undefined };
            },
            release() {},
          });
          return client;
        },
      } as unknown as Pool;
      const delayedReconciler = new PgDataEffectReconciler(fixture.pool, () => delayedEvidencePool,
        { validateEvidencePool: (pool, target) => pool === delayedEvidencePool && target.routeId === published.routeId
          && target.sourceId === 'source-a' && target.version === 1 && target.tenantId === 'tenant-a' });
      const pendingReconcile = delayedReconciler.reconcile(actor, rolledBack);
      await startedEvidence;
      try {
        await new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 200 }).withExclusiveTransaction(async query => {
          await query('SELECT 1');
        });
      } finally {
        releaseEvidence();
      }
      assert.equal(await pendingReconcile, 'UNKNOWN');

      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      const unknownCommitPool = {
        async connect() {
          const client = Object.assign(new EventEmitter(), {
            async query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
              if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
              if (sql === 'COMMIT') throw new Error('remote commit response lost');
              return { rows: [], rowCount: 0 };
            },
            release() {},
          });
          return client;
        },
      } as unknown as Pool;
      assert.equal(await new PgDataEffectReconciler(fixture.pool, () => unknownCommitPool,
        { validateEvidencePool: (pool, target) => pool === unknownCommitPool && target.routeId === published.routeId
          && target.sourceId === 'source-a' && target.version === 1 && target.tenantId === 'tenant-a' }).reconcile(actor, rolledBack), 'UNKNOWN');
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'UNKNOWN');

      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      const unavailablePool = { async connect() { return new Promise(() => {}); } } as unknown as Pool;
      const timeoutReconciler = new PgDataEffectReconciler(fixture.pool, () => unavailablePool, { evidenceTimeoutMs: 25,
        validateEvidencePool: (pool, target) => pool === unavailablePool && target.routeId === published.routeId
          && target.sourceId === 'source-a' && target.version === 1 && target.tenantId === 'tenant-a' });
      assert.equal(await timeoutReconciler.reconcile(actor, rolledBack), 'UNKNOWN');
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'UNKNOWN');

      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      let rejectBlackHole!: (error: Error) => void;
      let blackHoleStarted!: () => void;
      let destroyedBlackHoleClient = false;
      const blackHoleStartedPromise = new Promise<void>(resolve => { blackHoleStarted = resolve; });
      const blackHolePool = {
        async connect() {
          return Object.assign(new EventEmitter(), {
            query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return Promise.resolve({ rows: [{ role_name: 'tenant_app' }], rowCount: 1 });
              if (sql.startsWith('SELECT NOT role.rolsuper')) return Promise.resolve({ rows: [{ eligible: true }], rowCount: 1 });
              if (sql.includes('FROM foundation_data.effect_commit')) {
                blackHoleStarted();
                return new Promise((_resolve, reject) => { rejectBlackHole = reject; });
              }
              return Promise.resolve({ rows: [], rowCount: 1, command: sql === 'COMMIT' ? 'COMMIT' : undefined });
            },
            release(destroy: boolean) {
              destroyedBlackHoleClient = destroy;
              if (destroy) rejectBlackHole(new Error('client destroyed after deadline'));
            },
          });
        },
      } as unknown as Pool;
      const deadlineReconciler = new PgDataEffectReconciler(fixture.pool, () => blackHolePool, { evidenceTimeoutMs: 25,
        validateEvidencePool: (pool, target) => pool === blackHolePool && target.routeId === published.routeId
          && target.sourceId === 'source-a' && target.version === 1 && target.tenantId === 'tenant-a' });
      const deadlineOutcome = deadlineReconciler.reconcile(actor, rolledBack);
      await blackHoleStartedPromise;
      const deadlineResult = await Promise.race([deadlineOutcome, new Promise(resolve => setTimeout(() => resolve('timeout'), 200))]);
      if (deadlineResult === 'timeout') {
        rejectBlackHole(new Error('test cleanup'));
        await deadlineOutcome.catch(() => {});
      }
      assert.equal(deadlineResult, 'UNKNOWN');
      assert.equal(destroyedBlackHoleClient, true);

      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      const wrappedNetworkFailurePool = {
        async connect() {
          const client = Object.assign(new EventEmitter(), {
            async query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
              if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
              if (sql.includes('FROM foundation_data.effect_commit')) throw Object.assign(new Error('evidence DNS lookup failed'), { code: 'ENOTFOUND' });
              if (sql === 'ROLLBACK') throw Object.assign(new Error('rollback socket closed'), { code: 'ECONNRESET' });
              return { rows: [], rowCount: 1, command: sql };
            },
            release() {},
          });
          return client;
        },
      } as unknown as Pool;
      assert.equal(await new PgDataEffectReconciler(fixture.pool, () => wrappedNetworkFailurePool,
        { validateEvidencePool: (pool, target) => pool === wrappedNetworkFailurePool && target.routeId === published.routeId
          && target.sourceId === 'source-a' && target.version === 1 && target.tenantId === 'tenant-a' }).reconcile(actor, rolledBack), 'UNKNOWN');
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'UNKNOWN');

      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      const unboundEvidencePool = {
        async connect() {
          const client = Object.assign(new EventEmitter(), {
            async query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
              if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
              if (sql.includes('FROM foundation_data.effect_commit')) return { rows: [{}], rowCount: 1 };
              return { rows: [], rowCount: 1, command: sql };
            },
            release() {},
          });
          return client;
        },
      } as unknown as Pool;
      const rejectUnboundPool = new PgDataEffectReconciler(fixture.pool, () => unboundEvidencePool,
        { validateEvidencePool: () => false });
      await assert.rejects(rejectUnboundPool.reconcile(actor, rolledBack), { code: 'INVALID_INPUT' });
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'STARTED');

      const validationFailure = Object.assign(new Error('route registry unavailable'), { code: 'ECONNRESET' });
      const rejectValidatorFailure = new PgDataEffectReconciler(fixture.pool, () => unknownCommitPool, {
        validateEvidencePool: () => { throw validationFailure; },
      });
      await assert.rejects(rejectValidatorFailure.reconcile(actor, rolledBack), validationFailure);
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'STARTED');

      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      const untypedAcquireFailurePool = { async connect() { throw new Error('evidence connection unavailable'); } } as unknown as Pool;
      const untypedAcquireFailure = new PgDataEffectReconciler(fixture.pool, () => untypedAcquireFailurePool, {
        validateEvidencePool: pool => pool === untypedAcquireFailurePool,
      });
      assert.equal(await untypedAcquireFailure.reconcile(actor, rolledBack), 'UNKNOWN');
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'UNKNOWN');

      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      const untypedQueryFailurePool = {
        async connect() {
          return Object.assign(new EventEmitter(), {
            async query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
              if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
              if (sql.includes('FROM foundation_data.effect_commit')) {
                throw Object.assign(new Error('evidence socket failure'), { syscall: 'connect', address: '127.0.0.1', port: 5432 });
              }
              return { rows: [], rowCount: 1, command: sql };
            },
            release() {},
          });
        },
      } as unknown as Pool;
      const untypedQueryFailure = new PgDataEffectReconciler(fixture.pool, () => untypedQueryFailurePool, {
        validateEvidencePool: pool => pool === untypedQueryFailurePool,
      });
      assert.equal(await untypedQueryFailure.reconcile(actor, rolledBack), 'UNKNOWN');
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'UNKNOWN');

      await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
      const programmerFailure = new Error('result adapter bug');
      const brokenEvidencePool = {
        async connect() {
          return Object.assign(new EventEmitter(), {
            async query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
              if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
              if (sql.includes('FROM foundation_data.effect_commit')) throw programmerFailure;
              return { rows: [], rowCount: 1, command: sql };
            },
            release() {},
          });
        },
      } as unknown as Pool;
      await assert.rejects(new PgDataEffectReconciler(fixture.pool, () => brokenEvidencePool,
        { validateEvidencePool: pool => pool === brokenEvidencePool }).reconcile(actor, rolledBack), programmerFailure);
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'STARTED');

      const applicationError = Object.assign(new Error('application validation failure'), {
        syscall: 'deserialize', address: 'route-a', errno: 1234,
      });
      const applicationFailurePool = {
        async connect() {
          return Object.assign(new EventEmitter(), {
            async query(sql: string) {
              if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
              if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
              if (sql.includes('FROM foundation_data.effect_commit')) throw applicationError;
              return { rows: [], rowCount: 1, command: sql };
            },
            release() {},
          });
        },
      } as unknown as Pool;
      await assert.rejects(new PgDataEffectReconciler(fixture.pool, () => applicationFailurePool,
        { validateEvidencePool: pool => pool === applicationFailurePool }).reconcile(actor, rolledBack), applicationError);
      assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'STARTED');

      for (const code of ['08004', '08P01']) {
        await query("UPDATE foundation.security_effect SET state='STARTED' WHERE id=$1", [rolledBack]);
        const databaseError = Object.assign(new Error(`evidence failure ${code}`), { code });
        const sqlStateFailurePool = {
          async connect() {
            return Object.assign(new EventEmitter(), {
              async query(sql: string) {
                if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }], rowCount: 1 };
                if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }], rowCount: 1 };
                if (sql.includes('FROM foundation_data.effect_commit')) throw databaseError;
                return { rows: [], rowCount: 1, command: sql };
              },
              release() {},
            });
          },
        } as unknown as Pool;
        const strictSqlStateReconciler = new PgDataEffectReconciler(fixture.pool, () => sqlStateFailurePool,
          { validateEvidencePool: pool => pool === sqlStateFailurePool });
        await assert.rejects(strictSqlStateReconciler.reconcile(actor, rolledBack), databaseError);
        assert.equal((await query('SELECT state FROM foundation.security_effect WHERE id=$1', [rolledBack])).rows[0]?.state, 'STARTED');
      }

    } finally {
      await data.close();
      await evidencePool.end();
      await fixture.pool.query(`DROP OWNED BY ${appRole}, ${evidenceRole}; DROP ROLE ${appRole}, ${evidenceRole}`);
    }
    const concurrent = await Promise.allSettled([
      publisher.publish(actor, { ...key, expectedVersion: 1 }),
      publisher.publish(actor, { ...key, expectedVersion: 1 }),
    ]);
    assert.equal(concurrent.filter(attempt => attempt.status === 'fulfilled').length, 1);
    const conflict = concurrent.find(attempt => attempt.status === 'rejected');
    assert.match(String(conflict?.reason), /VERSION_CONFLICT/);
    assert.equal((await resolveRoute(query, { ...key, expectedVersion: 2 })).routeId, published.routeId);

    let notifyStarted!: () => void;
    let releasePermit!: () => void;
    const started = new Promise<void>(resolve => { notifyStarted = resolve; });
    const release = new Promise<void>(resolve => { releasePermit = resolve; });
    const previousOperation = permits.runAuthorizedOperation(actor, scope, 'READ', async oldPermit => {
      assert.ok(oldPermit.routeHandle);
      notifyStarted();
      await release;
      assert.equal(requireRouteHandle(oldPermit, oldPermit.routeHandle, 'tenant-a', 2).version, 2);
    }, { route: { ...route, expectedVersion: 2 } });
    await Promise.race([started, previousOperation]);
    const publishing = publisher.publish(actor, { ...key, expectedVersion: 2 });
    const publication = Promise.allSettled([previousOperation, publishing]);
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        const { rows } = await fixture.pool.query<{ waiting: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
              AND mode='ExclusiveLock' AND NOT granted
          ) AS waiting
        `);
        waiting = rows[0]?.waiting === true;
        if (!waiting) await delay(10);
      }
      assert.ok(waiting, 'publication must wait for the previous permit');
      assert.equal((await resolveRoute(query, key)).version, 2);
    } finally {
      releasePermit();
      await publication;
    }
    await previousOperation;
    assert.equal((await publishing).version, 3);
    await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => assert.fail('old route ran'),
      { route: { ...route, expectedVersion: 2 } }), /VERSION_CONFLICT/);


    await fixture.pool.query(`
      INSERT INTO foundation.registry_node (category,id,name,order_key,state,version,code,service_name)
      VALUES ('MODULE','returns','returns','returns','ACTIVE',1,'returns','returns');
      INSERT INTO foundation.datasource_binding (id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
      VALUES ('binding-fallback','tenant-a','returns','primary',NULL,'TENANT_FIRST',false,'ACTIVE',1);
    `);
    const fallbackKey = { ...key, moduleId: 'returns' };
    const fallback = await publisher.publish(actor, fallbackKey);
    assert.equal(fallback.matchedRule, 'TENANT_DEFAULT');
    assert.equal(fallback.sourceId, 'source-a');
    assert.deepEqual(await resolveRoute(query, fallbackKey), fallback);
    await fixture.pool.query("UPDATE foundation.datasource_binding SET is_default=false,version=version+1 WHERE id='binding-a'");
    await assert.rejects(resolveRoute(query, fallbackKey), /ROUTE_NOT_CONFIGURED/);
    await fixture.pool.query("UPDATE foundation.datasource_binding SET state='INACTIVE',version=version+1 WHERE id='binding-a'");
    await assert.rejects(resolveRoute(query, key), /ROUTE_NOT_CONFIGURED/);
  } finally {
    await fixture.close();
  }
});


test('ordinary route publisher cannot move an existing binding to a different source', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query(`
      INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES('tenant-route-move','Route Move','ACTIVE','READY','SHARED',1);
      INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code,service_name)
      VALUES('MODULE','orders','orders','orders','ACTIVE',1,'orders','orders');
      INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
      VALUES('DATASOURCE','source-before','SOURCE','source-before','source-before','ACTIVE',1,'postgres',true),
        ('DATASOURCE','source-after','SOURCE','source-after','source-after','ACTIVE',1,'postgres',true);
      INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
      VALUES('binding-route-move','tenant-route-move','orders','primary','source-before','TENANT_FIRST',true,'ACTIVE',1);
      INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('tenant-route-move','tenant-route-move',0);
    `);
    const identities = new PgSessionIdentityAdapter(fixture.pool);
    await identities.registerSubject('route-move-subject');
    const credential = await identities.issueSession('route-move-subject',60_000);
    const actor = await new TenantContextFactory(identities,{ async assertCanSelect() {} }).create(credential,'tenant-route-move');
    await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
      VALUES('route-move-admin','route-move-subject','PLATFORM',ARRAY['module-route:manage'],false,'ACTIVE',1)`);
    const publisher = new PgRoutePublisher(fixture.pool);
    const request = { tenantId: 'tenant-route-move', moduleId: 'orders', alias: 'primary' };
    const first = await publisher.publish(actor,request);
    await fixture.pool.query("UPDATE foundation.datasource_binding SET source_id='source-after',version=version+1 WHERE id='binding-route-move'");

    await assert.rejects(publisher.publish(actor,{ ...request, expectedVersion: first.version }),{ code: 'CONFLICT' });
    assert.deepEqual((await fixture.pool.query('SELECT source_id,version FROM foundation.data_route WHERE id=$1',[first.routeId])).rows,
      [{ source_id: 'source-before', version: 1 }]);
  } finally {
    await fixture.close();
  }
});

test('mixed deployment routes identical keys to the shared database and two distinct dedicated databases', async () => {
  const control = await createPgFixture();
  const dedicatedB = await createPgFixture();
  const dedicatedB1 = await createPgFixture();
  const targets = [
    { tenant: 'shared', source: 'shared-source', mode: 'SHARED', fixture: control },
    { tenant: 'dedicated-b', source: 'b-source', mode: 'DEDICATED', fixture: dedicatedB },
    { tenant: 'dedicated-b1', source: 'b1-source', mode: 'DEDICATED', fixture: dedicatedB1 },
  ] as const;
  const role = 'mixed_' + control.pool.options.database;
  const openedRoutes: Array<{ tenantId: string; sourceId: string }> = [];
  const data = new PackagedDataService(control.pool, {
    createPool(route) {
      const target = targets.find(item => item.source === route.sourceId && item.tenant === route.tenantId);
      assert.ok(target);
      openedRoutes.push({ tenantId: route.tenantId, sourceId: route.sourceId });
      const pool = new Pool({ ...target.fixture.pool.options, user: role, max: 1 });
      return pool;
    },
  });
  try {
    await control.pool.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS`);
    const identities = new PgSessionIdentityAdapter(control.pool);
    await identities.registerSubject('mixed-actor');
    const credential = await identities.issueSession('mixed-actor', 60_000);
    const contexts = new TenantContextFactory(identities, { async assertCanSelect() {} });
    await control.pool.query(`
      INSERT INTO foundation.registry_node (category,id,name,order_key,state,version,code,service_name)
      VALUES ('MODULE','mixed-orders','Orders','orders','ACTIVE',1,'orders','orders');
      INSERT INTO foundation.administrator (id,subject_id,scope_type,actions,is_owner,state,version)
      VALUES ('mixed-admin','mixed-actor','PLATFORM',ARRAY['module-route:manage'],false,'ACTIVE',1);
    `);
    const publisher = new PgRoutePublisher(control.pool);
    for (const { tenant, source, mode, fixture } of targets) {
      await control.pool.query(`
        INSERT INTO foundation.tenant (id,name,local_state,provisioning_state,isolation_mode,version)
        VALUES ($1,$1,'ACTIVE','READY',$2,1)`, [tenant, mode]);
      await control.pool.query("INSERT INTO foundation.tenant_closure VALUES ($1,$1,0)", [tenant]);
      await control.pool.query("INSERT INTO foundation.membership (tenant_id,subject_id,state,version) VALUES ($1,'mixed-actor','ACTIVE',1)", [tenant]);
      await control.pool.query(`
        INSERT INTO foundation.access_grant (id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by)
        VALUES ($1,'mixed-actor',$1,'orders',ARRAY['read'],false,now()-interval '1 minute',now()+interval '1 minute','ACTIVE',1,'mixed-actor')`, [tenant]);
      await control.pool.query(`
        INSERT INTO foundation.registry_node (category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
        VALUES ('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true)`, [source]);
      await control.pool.query(`
        INSERT INTO foundation.datasource_binding (id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
        VALUES ($1,$1,'mixed-orders','primary',$2,'TENANT_FIRST',false,'ACTIVE',1)`, [tenant, source]);
      await fixture.pool.query(`
        CREATE TABLE public.mixed_orders (tenant_id text NOT NULL, id text NOT NULL, value text NOT NULL, PRIMARY KEY (tenant_id,id));
        ALTER TABLE public.mixed_orders ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.mixed_orders FORCE ROW LEVEL SECURITY;
        CREATE POLICY tenant_scope ON public.mixed_orders USING (tenant_id=current_setting('foundation.tenant_id',true));
        GRANT SELECT ON public.mixed_orders TO ${role};
      `);
      await fixture.pool.query("INSERT INTO public.mixed_orders VALUES ($1,'same-id',$1),('foreign','same-id','foreign')", [tenant]);
      const actor = await contexts.create(credential, tenant);
      await publisher.publish(actor, { moduleId: 'mixed-orders', alias: 'primary', tenantId: tenant });
    }

    const route = { moduleId: 'mixed-orders', alias: 'primary' };
    const selectedTenant = targets[0]!.tenant;
    const selectedActor = await contexts.create(credential, selectedTenant);
    const openedBeforeRejectedRoutes = openedRoutes.length;
    assert.throws(() => data.runScopedTransaction(selectedActor,
      { targetTenantId: targets[1]!.tenant, resource: 'orders', action: 'read' }, 'READ',
      { ...route, expectedVersion: 1 }, async () => assert.fail('a mismatched selected tenant must not reach a data database')),
    /FORBIDDEN/);
    await assert.rejects(data.runScopedTransaction(selectedActor,
      { targetTenantId: selectedTenant, resource: 'orders', action: 'read' }, 'READ',
      { ...route, expectedVersion: 2 }, async () => assert.fail('a stale route version must not reach a data database')),
    /VERSION_CONFLICT/);
    assert.equal(openedRoutes.length, openedBeforeRejectedRoutes,
      'tenant and route-version rejection must happen before opening any shared or dedicated data pool');

    for (const { tenant, fixture } of targets) {
      const actor = await contexts.create(credential, tenant);
      const rows = await data.runScopedTransaction(actor, { targetTenantId: tenant, resource: 'orders', action: 'read' }, 'READ',
        { ...route, expectedVersion: 1 }, async query => (await query(
          "SELECT value, current_database() AS database FROM public.mixed_orders WHERE id='same-id'",
        )).rows);
      assert.deepEqual(rows, [{ value: tenant, database: fixture.pool.options.database }]);
    }
  } finally {
    await data.close();
    await dedicatedB1.close();
    await dedicatedB.close();
    await control.pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    await control.close();
  }
});
