import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { createPgFixture, resolvePgFixtureEndpoint } from './fixture.js';

test('fixture chooses a reachable endpoint for Linux Docker and Docker Desktop hosts', () => {
  assert.deepEqual(resolvePgFixtureEndpoint('Ubuntu Core 24', { 'tsf-tenant_test_default': { IPAddress: '172.20.0.3' } }, '0.0.0.0:49152', 'tsf-tenant_test_default'), { host: '172.20.0.3', port: 5432 });
  assert.deepEqual(resolvePgFixtureEndpoint('Docker Desktop', {}, '127.0.0.1:49152', 'tsf-tenant_test_default'), { host: '127.0.0.1', port: 49152 });
  assert.throws(() => resolvePgFixtureEndpoint('Docker Desktop', {}, '', 'tsf-tenant_test_default'), /PG_TEST_PUBLISHED_PORT_INVALID/);
});

test('isolated PostgreSQL fixture accepts queries from the WSL test process', async t => {
  const fixture = await createPgFixture();
  t.after(() => fixture.close());

  assert.ok(fixture.port > 0 && fixture.port <= 65_535);
  const result = await fixture.pool.query<{ readonly connected: number }>('SELECT 1 AS connected');
  assert.equal(result.rows[0]?.connected, 1);
});

test('fixture close waits for independent PostgreSQL pools to disconnect before dropping the database', async () => {
  const fixture = await createPgFixture();
  const independent = new Pool({ ...fixture.pool.options, max: 1 });
  const errors: unknown[] = [];
  independent.on('error', error => errors.push(error));
  let closeFinished = false;
  let closed = false;
  try {
    await independent.query('SELECT 1');
    const closing = fixture.close().then(() => { closeFinished = true; });
    await delay(50);
    assert.equal(closeFinished, false, 'fixture must not force terminate a separate live pool');
    await independent.end();
    closed = true;
    await closing;
    assert.deepEqual(errors, []);
  } finally {
    if (!closed) await independent.end();
    if (!closeFinished) await fixture.close();
  }
});

test('fixture close can be retried after a drain timeout and drops its database before closing admin', async () => {
  const fixture = await createPgFixture();
  const independent = new Pool({ ...fixture.pool.options, max: 1 });
  const checker = new Pool({ ...fixture.adminConfig('foundation_test'), max: 1 });
  let fixtureClosed = false;
  try {
    await independent.query('SELECT 1');
    await assert.rejects(fixture.close(), /PG_TEST_DATABASE_CONNECTIONS_NOT_DRAINED/);
    const retained = await checker.query<{ readonly exists: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1) AS exists', [fixture.database]);
    assert.equal(retained.rows[0]?.exists, true, 'failed cleanup must retain the target and admin handles for retry');

    await independent.end();
    await fixture.close();
    fixtureClosed = true;
    const dropped = await checker.query<{ readonly exists: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1) AS exists', [fixture.database]);
    assert.equal(dropped.rows[0]?.exists, false);
  } finally {
    if (!fixtureClosed) {
      await independent.end().catch(() => undefined);
      await fixture.close().catch(() => undefined);
    }
    await checker.end();
  }
});
