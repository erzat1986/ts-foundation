import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { runScopedTransaction } from '../../packages/tenant-postgres/src/data-scope.js';

test('loss of the COMMIT response preserves uncertain outcome and discards the connection', async () => {
  const calls: string[] = [];
  const failure = new Error('commit response lost');
  let discarded = false;
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'COMMIT') throw failure;
      return { rows: [{ eligible: true }] };
    },
    release(broken: boolean) { discarded = broken; },
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async () => {}),
    { code: 'UNKNOWN_EFFECT', cause: failure });
  assert.equal(calls.at(-1), 'COMMIT');
  assert.equal(calls.includes('ROLLBACK'), false);
  assert.equal(discarded, true);
});

test('a definite PostgreSQL COMMIT error is preserved and the aborted transaction is rolled back', async () => {
  const failure = Object.assign(new Error('deferred constraint failed'), { code: '23514' });
  const calls: string[] = [];
  let discarded = false;
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'COMMIT') throw failure;
      return { rows: [], command: sql };
    },
    release(broken: boolean) { discarded = broken; },
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async () => {}), failure);
  assert.equal(calls.includes('ROLLBACK'), true);
  assert.equal(discarded, false);
});

test('a COMMIT response reporting ROLLBACK is a definite transaction failure', async () => {
  let discarded = false;
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'COMMIT') return { command: 'ROLLBACK' };
      return { rows: [] };
    },
    release(broken: boolean) { discarded = broken; },
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async () => {}),
    { code: '40000' });
  assert.equal(calls.includes('ROLLBACK'), true);
  assert.equal(discarded, false);
});

test('malformed commit evidence is rejected before borrowing a connection', async () => {
  const pool = { async connect() { assert.fail('invalid request borrowed a connection'); } } as unknown as Pool;
  const marker = { effectId: 'effect', routeId: 'route', sourceId: 'source', version: 1 };
  for (const invalid of [
    { ...marker, effectId: '' }, { ...marker, routeId: 'x'.repeat(129) },
    { ...marker, sourceId: ' source' }, { ...marker, version: 2_147_483_648 },
  ]) {
    await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async () => {}, invalid),
      { code: 'INVALID_INPUT' });
  }
});

test('only the effect marker primary-key conflict maps to IDEMPOTENCY_CONFLICT', async () => {
  for (const [constraint, expected] of [
    ['effect_commit_pkey', 'IDEMPOTENCY_CONFLICT'],
    ['other_unique_constraint', '23505'],
  ] as const) {
    const conflict = Object.assign(new Error('unique violation'), { code: '23505', constraint });
    const client = Object.assign(new EventEmitter(), {
      async query(sql: string) {
        if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
        if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
          if (sql.startsWith('INSERT INTO foundation_data.effect_commit')) throw conflict;
          if (sql === 'UPDATE public.business_record SET value=$1') return { rows: [], command: 'UPDATE', rowCount: 1 };
        return { rows: [] };
      },
      release() {},
    });
    const pool = { async connect() { return client; } } as unknown as Pool;
    await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
      async query => { await query('UPDATE public.business_record SET value=$1', ['changed']); },
      { effectId: 'effect-a', routeId: 'route-a', sourceId: 'source-a', version: 1 }),
    error => (error as { code?: string }).code === expected);
  }
});

test('connection acquisition timeout is bounded and distinct from an unknown transaction effect', async () => {
  const pool = { async connect() { return new Promise(() => {}); } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(
    pool, 'tenant-a', 'READ', new AbortController().signal, async () => {}, undefined,
    { acquireTimeoutMs: 10 },
  ), { code: 'DATA_CONNECTION_TIMEOUT' });
});

test('connection acquisition is canceled and destroys a client that arrives late', async () => {
  const controller = new AbortController();
  let returnClient!: (client: object) => void;
  let discarded = false;
  const connection = new Promise<object>(resolve => { returnClient = resolve; });
  const pool = { async connect() { return connection; } } as unknown as Pool;
  const transaction = runScopedTransaction(pool, 'tenant-a', 'READ', controller.signal, async () => {}, undefined,
    { acquireTimeoutMs: 1000 });
  controller.abort(new Error('request canceled'));
  await assert.rejects(transaction, /request canceled/);

  const client = Object.assign(new EventEmitter(), {
    async query() { return { rows: [] }; },
    release(broken: boolean) { discarded = broken; },
  });
  returnClient(client);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(discarded, true);
});

test('connection acquisition rechecks abort after listener registration', async () => {
  let aborted = false;
  const signal = {
    get aborted() { return aborted; },
    reason: new Error('abort raced listener setup'),
    throwIfAborted() {},
    addEventListener(_type: string, listener: () => void) { aborted = true; listener(); },
    removeEventListener() {},
  } as unknown as AbortSignal;
  let connectCalled = false;
  const pool = { async connect() { connectCalled = true; throw new Error('connection should not start'); } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'READ', signal, async () => {}, undefined,
    { acquireTimeoutMs: 100 }), /abort raced listener setup/);
  assert.equal(connectCalled, false);
});

test('a failed BEGIN response discards the possibly open transaction connection', async () => {
  const failure = new Error('BEGIN response lost');
  let discarded = false;
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      if (sql === 'BEGIN') throw failure;
      return { rows: [{ eligible: true }] };
    },
    release(broken: boolean) { discarded = broken; },
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async () => {}), failure);
  assert.equal(discarded, true);
});

test('abort during transaction setup stops the next setup query and destroys the connection', async () => {
  const controller = new AbortController();
  let finishTimeoutSetup!: () => void;
  const timeoutSetup = new Promise<void>(resolve => { finishTimeoutSetup = resolve; });
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql.startsWith('SELECT set_config')) await timeoutSetup;
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      return { rows: [], command: sql };
    },
    release(destroyed: boolean) { if (destroyed) finishTimeoutSetup(); },
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  const transaction = runScopedTransaction(pool, 'tenant-a', 'READ', controller.signal, async () => {
    assert.fail('aborted setup must not reach the callback');
  });
  const fallback = setTimeout(finishTimeoutSetup, 100);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('setup canceled'));
  try { await assert.rejects(transaction, /setup canceled/); }
  finally { clearTimeout(fallback); }
  assert.equal(calls.some(sql => sql.startsWith('SELECT NOT role.rolsuper')), false);
  assert.equal(calls.includes('ROLLBACK'), false);
});

test('abort destroys a client with an in-flight business query', async () => {
  const controller = new AbortController();
  let queryStarted!: () => void;
  const started = new Promise<void>(resolve => { queryStarted = resolve; });
  let rejectQuery!: (error: Error) => void;
  let destroyed = false;
  const client = Object.assign(new EventEmitter(), {
    query(sql: string) {
      if (sql === 'SELECT current_user AS role_name') return Promise.resolve({ rows: [{ role_name: 'tenant_app' }] });
      if (sql.startsWith('SELECT NOT role.rolsuper')) return Promise.resolve({ rows: [{ eligible: true }] });
      if (sql === 'SELECT pending') {
        queryStarted();
        return new Promise((_resolve, reject) => { rejectQuery = reject; });
      }
      return Promise.resolve({ rows: [], command: sql });
    },
    release(force: boolean) {
      destroyed = force;
      if (force) rejectQuery(new Error('socket destroyed'));
    },
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  const transaction = runScopedTransaction(pool, 'tenant-a', 'WRITE', controller.signal, async query => {
    await query('SELECT pending');
  });
  await started;
  controller.abort(new Error('business query canceled'));
  const outcome = await Promise.race([
    transaction.then(() => 'completed', error => error),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 100)),
  ]);
  if (outcome === 'timeout') {
    rejectQuery(new Error('test cleanup'));
    await transaction.catch(() => {});
  }
  assert.notEqual(outcome, 'timeout', 'aborted query must settle without waiting for its normal completion');
  assert.match(String((outcome as Error).message), /business query canceled/);
  assert.equal(destroyed, true);
});

test('abort does not wait for an in-flight query that ignores client destruction', async () => {
  const controller = new AbortController();
  let queryStarted!: () => void;
  const started = new Promise<void>(resolve => { queryStarted = resolve; });
  let destroyed = false;
  const client = Object.assign(new EventEmitter(), {
    query(sql: string) {
      if (sql === 'SELECT current_user AS role_name') return Promise.resolve({ rows: [{ role_name: 'tenant_app' }] });
      if (sql.startsWith('SELECT NOT role.rolsuper')) return Promise.resolve({ rows: [{ eligible: true }] });
      if (sql === 'SELECT black hole') { queryStarted(); return new Promise(() => {}); }
      return Promise.resolve({ rows: [], command: sql });
    },
    release(force: boolean) { destroyed ||= force; },
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  const transaction = runScopedTransaction(pool, 'tenant-a', 'READ', controller.signal,
    async query => query('SELECT black hole'), undefined, { queryDrainTimeoutMs: 5_000 });
  await started;
  controller.abort(new Error('evidence deadline reached'));
  const outcome = await Promise.race([
    transaction.then(() => 'completed', error => error),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 100)),
  ]);
  assert.notEqual(outcome, 'timeout', 'abort must settle without waiting for queryDrainTimeoutMs');
  assert.match(String((outcome as Error).message), /evidence deadline reached/);
  assert.equal(destroyed, true);
});

test('an unawaited query failure is drained before commit and rolls back the transaction', async () => {
  const calls: string[] = [];
  const failure = new Error('unawaited query failed');
  const client = Object.assign(new EventEmitter(), {
    query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return Promise.resolve({ rows: [{ role_name: 'tenant_app' }] });
      if (sql.startsWith('SELECT NOT role.rolsuper')) return Promise.resolve({ rows: [{ eligible: true }] });
      if (sql === 'SELECT fail') return new Promise((_, reject) => setTimeout(() => reject(failure), 5));
      return Promise.resolve({ rows: [{ eligible: true }], command: sql });
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
    async query => { void query('SELECT fail'); }), failure);
  assert.equal(calls.includes('COMMIT'), false);
  assert.equal(calls.includes('ROLLBACK'), true);
});

test('callback failure drains pending queries before issuing rollback', async () => {
  const callbackFailure = new Error('callback failed');
  let pendingSettled = false;
  let rollbackSawSettledQuery = false;
  const client = Object.assign(new EventEmitter(), {
    query(sql: string) {
      if (sql === 'SELECT pending') return new Promise((_resolve, reject) => setTimeout(() => {
        pendingSettled = true;
        reject(new Error('pending query failed'));
      }, 10));
      if (sql === 'ROLLBACK') rollbackSawSettledQuery = pendingSettled;
      if (sql === 'SELECT current_user AS role_name') return Promise.resolve({ rows: [{ role_name: 'tenant_app' }] });
      if (sql.startsWith('SELECT NOT role.rolsuper')) return Promise.resolve({ rows: [{ eligible: true }] });
      return Promise.resolve({ rows: [], command: sql });
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
    void query('SELECT pending');
    throw callbackFailure;
  }), callbackFailure);
  assert.equal(rollbackSawSettledQuery, true);
});

test('a pending query that never settles is bounded and destroys its client', async () => {
  let destroyed = false;
  let committed = false;
  const client = Object.assign(new EventEmitter(), {
    query(sql: string) {
      if (sql === 'SELECT current_user AS role_name') return Promise.resolve({ rows: [{ role_name: 'tenant_app' }] });
      if (sql.startsWith('SELECT NOT role.rolsuper')) return Promise.resolve({ rows: [{ eligible: true }] });
      if (sql === 'SELECT black hole') return new Promise(() => {});
      if (sql === 'COMMIT') committed = true;
      return Promise.resolve({ rows: [], command: sql });
    },
    release(destroy: boolean) { destroyed ||= destroy; },
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
    async query => { void query('SELECT black hole'); }, undefined, { queryDrainTimeoutMs: 5 }),
  { code: 'DATA_CONNECTION_TIMEOUT' });
  assert.equal(destroyed, true);
  assert.equal(committed, false);
});

test('statement timeout is installed before role validation and callback SQL', async () => {
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string, values?: unknown[]) {
      calls.push(`${sql}:${values?.join(',') ?? ''}`);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'COMMIT') return { command: 'COMMIT' };
      return { rows: [] };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await runScopedTransaction(pool, 'tenant-a', 'READ', new AbortController().signal,
    async query => { await query('SELECT 1'); }, undefined,
    { statementTimeoutMs: 25 });
  assert.equal(calls[1], "SELECT set_config('statement_timeout',$1,true):25ms");
  assert.equal(calls[2], 'SELECT current_user AS role_name:');
  assert.equal(calls[3]?.startsWith('SELECT NOT role.rolsuper'), true);
});

test('pool role privilege audit is repeated so runtime grants cannot rely on stale eligibility', async () => {
  const roleAudits: string[] = [];
  let currentRole = 'tenant_app';
  const pool = {
    async connect() {
      return Object.assign(new EventEmitter(), {
        async query(sql: string) {
          if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: currentRole }] };
          if (sql.startsWith('SELECT NOT role.rolsuper')) {
            roleAudits.push(currentRole);
            return { rows: [{ eligible: true }] };
          }
          return { rows: [], command: sql };
        },
        release() {},
      });
    },
  } as unknown as Pool;
  const run = () => runScopedTransaction(pool, 'tenant-a', 'READ', new AbortController().signal,
    async query => { await query('SELECT 1'); });

  await run();
  await run();
  assert.deepEqual(roleAudits, ['tenant_app', 'tenant_app']);

  currentRole = 'tenant_app_migrator';
  await run();
  assert.deepEqual(roleAudits, ['tenant_app', 'tenant_app', 'tenant_app_migrator']);
});

test('effect commit marker is refused unless the callback completed a business DML statement', async () => {
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
    async query => { await query('SELECT 1'); },
    { effectId: 'effect-a', routeId: 'route-a', sourceId: 'source-a', version: 1 }), { code: 'INVALID_INPUT' });
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
    async query => { await query("INSERT INTO foundation_data.effect_commit(effect_id) VALUES('forged')"); },
    { effectId: 'effect-b', routeId: 'route-a', sourceId: 'source-a', version: 1 }), { code: 'INVALID_INPUT' });
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
    async query => { await query('INSERT INTO foundation_data."effect_commit"(effect_id) VALUES($1)', ['forged']); },
    { effectId: 'effect-c', routeId: 'route-a', sourceId: 'source-a', version: 1 }), { code: 'INVALID_INPUT' });
  assert.equal(calls.some(sql => sql.startsWith('INSERT INTO foundation_data.effect_commit')), false);
  assert.equal(calls.some(sql => sql.includes('effect_commit')), false);
  assert.equal(calls.includes('ROLLBACK'), true);
});

test('a zero-row DML cannot produce a successful effect commit marker', async () => {
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'UPDATE nothing SET value=1') return { rows: [], command: 'UPDATE', rowCount: 0 };
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
    async query => { await query('UPDATE nothing SET value=1'); },
    { effectId: 'effect-zero', routeId: 'route-a', sourceId: 'source-a', version: 1 }), { code: 'INVALID_INPUT' });
  assert.equal(calls.some(sql => sql.includes('foundation_data.effect_commit')), false);
  assert.equal(calls.includes('COMMIT'), false);
  assert.equal(calls.includes('ROLLBACK'), true);
});

test('a multi-statement query records positive DML results before a later SELECT', async () => {
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'UPDATE business SET value=1; SELECT 1') return [
        { command: 'UPDATE', rowCount: 1, rows: [] },
        { command: 'SELECT', rowCount: 1, rows: [{ '?column?': 1 }] },
      ];
      if (sql === 'COMMIT') return { command: 'COMMIT', rows: [] };
      return { command: 'INSERT', rowCount: 1, rows: [] };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
    async query => { await query('UPDATE business SET value=1; SELECT 1'); },
    { effectId: 'effect-multi', routeId: 'route-a', sourceId: 'source-a', version: 1 });
  assert.equal(calls.some(sql => sql.includes('foundation_data.effect_commit')), true);
  assert.equal(calls.includes('COMMIT'), true);
});

test('invalid runtime boundary objects are rejected as INVALID_INPUT', async () => {
  let connected = false;
  const pool = { async connect() { connected = true; return {}; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'READ', null as never, async () => {}),
    { code: 'INVALID_INPUT' });
  await assert.rejects(runScopedTransaction(null as never, 'tenant-a', 'READ', new AbortController().signal,
    async () => {}), { code: 'INVALID_INPUT' });
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'READ', new AbortController().signal,
    null as never), { code: 'INVALID_INPUT' });
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'READ', new AbortController().signal,
    async () => {}), { code: 'INVALID_INPUT' });
  assert.equal(connected, true);
});

test('callback SQL cannot end the runner transaction or change its timeout', async () => {
  const calls: string[] = [];
  const callbackSql: string[] = [];
  const issuedDuringCallback: string[] = [];
  let callbackActive = false;
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (callbackActive) issuedDuringCallback.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'COMMIT') return { command: 'COMMIT' };
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  for (const sql of [
    'COMMIT', '/* comment */ END', 'ROLLBACK', 'BEGIN', 'START TRANSACTION',
    'CALL public.finish_transaction()', 'DO $$ BEGIN COMMIT; END $$',
    'EXECUTE previously_prepared_statement', 'PREPARE unsafe AS SELECT set_config(\'foundation.tenant_id\',\'other\',true)',
    'WITH changed AS (UPDATE business SET value=1 RETURNING *) SELECT * FROM changed',
    'UPDATE business SET value=1; COMMIT', "SET statement_timeout='0'", "SET LOCAL statement_timeout='0'",
    'RESET statement_timeout', 'RESET ALL', "SELECT set_config('statement_timeout','0',true)",
    "SELECT pg_catalog.set_config('row_security','off',true)",
    `SELECT pg_catalog."set_config"('row_security','off',true)`,
  ]) {
    await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
      async query => {
        callbackSql.push(sql);
        callbackActive = true;
        try { await query(sql); } finally { callbackActive = false; }
      }), { code: 'INVALID_INPUT' }, sql);
  }
  assert.deepEqual(issuedDuringCallback, []);
  assert.deepEqual(callbackSql, [
    'COMMIT', '/* comment */ END', 'ROLLBACK', 'BEGIN', 'START TRANSACTION',
    'CALL public.finish_transaction()', 'DO $$ BEGIN COMMIT; END $$',
    'EXECUTE previously_prepared_statement', 'PREPARE unsafe AS SELECT set_config(\'foundation.tenant_id\',\'other\',true)',
    'WITH changed AS (UPDATE business SET value=1 RETURNING *) SELECT * FROM changed',
    'UPDATE business SET value=1; COMMIT', "SET statement_timeout='0'", "SET LOCAL statement_timeout='0'",
    'RESET statement_timeout', 'RESET ALL', "SELECT set_config('statement_timeout','0',true)",
    "SELECT pg_catalog.set_config('row_security','off',true)",
    `SELECT pg_catalog."set_config"('row_security','off',true)`,
  ]);
});

test('a callback may catch a query error, roll back to a savepoint and complete an alternative write', async () => {
  const duplicate = Object.assign(new Error('duplicate'), { code: '23505' });
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'INSERT duplicate') throw duplicate;
      if (sql === 'UPDATE alternative') return { rows: [], command: 'UPDATE', rowCount: 1 };
      if (sql === 'COMMIT') return { rows: [], command: 'COMMIT' };
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
    await query('SAVEPOINT recover_duplicate');
    await assert.rejects(query('INSERT duplicate'), duplicate);
    await query('ROLLBACK TO SAVEPOINT recover_duplicate');
    await query('UPDATE alternative');
  }, { effectId: 'effect-recovered', routeId: 'route-a', sourceId: 'source-a', version: 1 });
  assert.equal(calls.some(sql => sql.includes('foundation_data.effect_commit')), true);
  assert.equal(calls.includes('COMMIT'), true);
});

test('an observed query error must be rolled back to a savepoint before commit', async () => {
  const failure = Object.assign(new Error('statement failed'), { code: '23505' });
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'INSERT duplicate') throw failure;
      if (sql === 'COMMIT') return { rows: [], command: 'COMMIT' };
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal,
    async query => { await assert.rejects(query('INSERT duplicate'), failure); }), failure);
  assert.equal(calls.includes('COMMIT'), false);
  assert.equal(calls.includes('ROLLBACK'), true);
});

test('rolling back to a later savepoint cannot recover an earlier query failure', async () => {
  const earlier = Object.assign(new Error('earlier failure'), { code: '23505' });
  const later = Object.assign(new Error('later failure'), { code: '23505' });
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'earlier failure') throw earlier;
      if (sql === 'later failure') throw later;
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
    await assert.rejects(query('earlier failure'), earlier);
    await query('SAVEPOINT later');
    await assert.rejects(query('later failure'), later);
    await query('ROLLBACK TO SAVEPOINT later');
    await query('UPDATE alternative');
  }), earlier);
  assert.equal(calls.includes('COMMIT'), false);
  assert.equal(calls.includes('ROLLBACK'), true);
});

test('query rejection observation survives then and awaited finally chains', async () => {
  const duplicate = Object.assign(new Error('duplicate'), { code: '23505' });
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'INSERT duplicate') throw duplicate;
      if (sql === 'UPDATE alternative') return { rows: [], command: 'UPDATE', rowCount: 1 };
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  for (const chain of ['then-catch', 'finally-catch', 'finally-awaited'] as const) {
    const savepoint = chain.replace('-', '_');
    await runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
      await query(`SAVEPOINT ${savepoint}`);
      const failed = query('INSERT duplicate');
      if (chain === 'then-catch') {
        await failed.then(() => undefined).catch(error => assert.equal(error, duplicate));
      } else if (chain === 'finally-catch') {
        await failed.finally(() => undefined).catch(error => assert.equal(error, duplicate));
      } else {
        try { await failed.finally(() => undefined); }
        catch (error) { assert.equal(error, duplicate); }
      }
      await query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await query('UPDATE alternative');
    });
  }
  assert.equal(calls.filter(sql => sql === 'COMMIT').length, 3);
});

test('an unawaited invalid query is tracked and prevents commit', async () => {
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
    void query(123 as unknown as string).catch(() => undefined);
  }), { code: 'INVALID_INPUT' });
  assert.equal(calls.includes('COMMIT'), false);
});

test('a rejected pool checkout after the acquisition deadline is handled', async () => {
  const reasons: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { reasons.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const pool = { async connect() {
      return new Promise((_resolve, reject) => setTimeout(() => reject(new Error('late connection failure')), 25));
    } } as unknown as Pool;
    await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'READ', new AbortController().signal,
      async () => {}, undefined, { acquireTimeoutMs: 5 }), { code: 'DATA_CONNECTION_TIMEOUT' });
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.deepEqual(reasons, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('rolling back to a savepoint clears DML success recorded after that savepoint', async () => {
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'INSERT business') return { rows: [], command: 'INSERT', rowCount: 1 };
      return { rows: [], command: sql };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(runScopedTransaction(pool, 'tenant-a', 'WRITE', new AbortController().signal, async query => {
    await query('SAVEPOINT before_write');
    await query('INSERT business');
    await query('ROLLBACK TO SAVEPOINT before_write');
  }, { effectId: 'effect-rolled-back', routeId: 'route-a', sourceId: 'source-a', version: 1 }),
  { code: 'INVALID_INPUT' });
  assert.equal(calls.some(sql => sql.includes('foundation_data.effect_commit')), false);
  assert.equal(calls.includes('COMMIT'), false);
});

test('scoped transactions install a finite default statement timeout', async () => {
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string, values?: unknown[]) {
      calls.push(`${sql}:${values?.join(',') ?? ''}`);
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'COMMIT') return { command: 'COMMIT' };
      return { rows: [] };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  await runScopedTransaction(pool, 'tenant-a', 'READ', new AbortController().signal,
    async query => { await query('SELECT 1'); });
  assert.equal(calls[1], "SELECT set_config('statement_timeout',$1,true):30000ms");
});

test('a confirmed COMMIT is the cancellation boundary and returns the committed result', async () => {
  const controller = new AbortController();
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      if (sql === 'SELECT current_user AS role_name') return { rows: [{ role_name: 'tenant_app' }] };
      if (sql.startsWith('SELECT NOT role.rolsuper')) return { rows: [{ eligible: true }] };
      if (sql === 'COMMIT') {
        controller.abort();
        return { command: 'COMMIT' };
      }
      return { rows: [] };
    },
    release() {},
  });
  const pool = { async connect() { return client; } } as unknown as Pool;
  assert.equal(await runScopedTransaction(pool, 'tenant-a', 'WRITE', controller.signal, async () => 'committed'), 'committed');
});
