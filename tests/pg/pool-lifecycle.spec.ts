import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { PgRoutePoolManager } from '../../packages/tenant-postgres/src/pool-manager.js';
import { createPgFixture } from './fixture.js';

test('route pools reuse the current version and drain a replaced pool', async () => {
  const fixture = await createPgFixture();
  const pools: Pool[] = [];
  const manager = new PgRoutePoolManager(() => {
    const pool = new Pool({ ...fixture.pool.options, max: 1 });
    pools.push(pool);
    return pool;
  });
  const route = { routeId: 'route-a', tenantId: 'tenant-a', sourceId: 'source-a', version: 1, matchedRule: 'EXACT' } as const;
  try {
    await manager.withPool(route, async oldPool => {
      const first = await oldPool.query('SELECT pg_backend_pid() AS pid');
      await manager.withPool(route, async reused => {
        assert.equal(reused, oldPool);
        assert.equal((await reused.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid, first.rows[0]?.pid);
      });
      await manager.withPool({ ...route, version: 2 }, async current => {
        assert.notEqual(current, oldPool);
        assert.notEqual((await current.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid, first.rows[0]?.pid);
      });
      await assert.rejects(manager.withPool(route, async () => assert.fail('stale pool acquired')), /VERSION_CONFLICT/);
      assert.equal((await oldPool.query('SELECT 1 AS n')).rows[0]?.n, 1);
    });
    assert.equal(pools.length, 2);
    await assert.rejects(pools[0]!.query('SELECT 1'), /after calling end/);
    await assert.rejects(manager.withPool({ ...route, version: 2 }, async () => {
      throw new Error('operation failed');
    }), /operation failed/);
    await manager.close();
    await assert.rejects(pools[1]!.query('SELECT 1'), /after calling end/);
    await assert.rejects(manager.withPool({ ...route, version: 2 }, async () => {}), /INVALID_LEASE/);
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test('pool configuration factory errors propagate before a route work callback starts', async () => {
  const setterError = new Error('host pool configuration rejected');
  const manager = new PgRoutePoolManager(() => { throw setterError; });
  const route = { routeId: 'route-config-error', tenantId: 'tenant-a', sourceId: 'source-a', version: 1, matchedRule: 'EXACT' } as const;
  let workStarted = false;

  await assert.rejects(manager.withPool(route, async () => {
    workStarted = true;
    return 'unexpected';
  }), error => error === setterError);
  assert.equal(workStarted, false, 'route work must not run with a pool whose configuration failed');
  await manager.close();
});
