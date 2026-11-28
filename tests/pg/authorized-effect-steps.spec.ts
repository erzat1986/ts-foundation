import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { AuthorizedEffectStepsError, PgBusinessPermitService } from '@ts-foundation/tenant-postgres';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const subjectId = `effect-steps-subject-${randomUUID()}`;
await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [subjectId]);
const session = (await fixture.pool.query<{ id: string }>(
  "INSERT INTO foundation.identity_session(subject_id,token_hash,expires_at,session_version) VALUES($1,$2,clock_timestamp()+interval '1 hour',1) RETURNING id::text AS id",
  [subjectId, randomUUID().replaceAll('-', '').padEnd(64, 'a')],
)).rows[0]!;
const actor = await new TenantContextFactory({
  async verify() { return { subjectId, sessionRef: session.id, identityVersion: 1, verifiedAt: new Date().toISOString() }; },
}, { async assertCanSelect() {} }).create('test-credential', 'effect-steps-tenant');
const tenantId = 'effect-steps-tenant';
const grantId = `effect-steps-grant-${randomUUID()}`;
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$1,'ACTIVE','READY','SHARED',1)", [tenantId]);
await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [tenantId, subjectId]);
await fixture.pool.query(
  "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
  [grantId, subjectId, tenantId],
);
const scope = { targetTenantId: tenantId, resource: 'reports', action: 'read' };

test('E01: every registered external step receives a fresh permit and receipt confirmation', async () => {
  const calls: string[] = [];
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'sequence-provider',
    async execute({ effectId }) { calls.push(`execute:${effectId}`); return { receiptReference: `receipt:${effectId}` }; },
    async resolve(effectId, receipt) { calls.push(`resolve:${effectId}:${receipt}`); return 'SUCCEEDED'; },
  }] });
  const result = await service.runAuthorizedEffectSteps({ actor, scope, providers: ['sequence-provider', 'sequence-provider'] });
  assert.deepEqual(result, { status: 'COMPLETED', steps: 2 });
  const ids = calls.filter(call => call.startsWith('execute:')).map(call => call.slice('execute:'.length));
  assert.equal(new Set(ids).size, 2);
  assert.deepEqual(calls, ids.flatMap(id => [`execute:${id}`, `resolve:${id}:receipt:${id}`]));
  const effects = await fixture.pool.query<{ state: string; provider_id: string }>(
    'SELECT state,provider_id FROM foundation.security_effect WHERE id=ANY($1::uuid[]) ORDER BY id', [ids],
  );
  assert.equal(effects.rowCount, 2);
  assert.ok(effects.rows.every(effect => effect.state === 'SUCCEEDED' && effect.provider_id === 'sequence-provider'));
});

test('E02/E03: UNKNOWN stops the sequence and reconciliation never replays execute', async () => {
  let executions = 0;
  let resolutions = 0;
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'reconcile-provider',
    async execute({ effectId }) { executions++; return { receiptReference: `receipt:${effectId}` }; },
    async resolve() { resolutions++; return resolution; },
  }] });
  let failure: unknown;
  await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers: ['reconcile-provider', 'reconcile-provider'] }), error => {
    failure = error;
    return error instanceof AuthorizedEffectStepsError && error.outcome === 'UNKNOWN' && error.stepIndex === 0 && error.completedSteps === 0;
  });
  assert.equal(executions, 1);
  assert.equal(resolutions, 1);
  const effectId = (failure as AuthorizedEffectStepsError).effectId!;
  const stored = await fixture.pool.query<{ receipt_reference: string; state: string }>(
    'SELECT receipt_reference,state FROM foundation.security_effect WHERE id=$1', [effectId],
  );
  assert.equal(stored.rows[0]!.receipt_reference, `receipt:${effectId}`);
  assert.equal(stored.rows[0]!.state, 'UNKNOWN');
  resolution = 'SUCCEEDED';
  assert.deepEqual(await service.reconcileEffect(effectId), { status: 'SUCCEEDED', effectId });
  assert.equal(executions, 1);
  assert.equal(resolutions, 2);
});

test('E02: a confirmed FAILED result stops before the next provider step', async () => {
  let executions = 0;
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'failed-provider',
    async execute({ effectId }) { executions++; return { receiptReference: `failed:${effectId}` }; },
    async resolve() { return 'FAILED'; },
  }] });
  await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers: ['failed-provider', 'failed-provider'] }), error =>
    error instanceof AuthorizedEffectStepsError && error.outcome === 'FAILED' && error.stepIndex === 0 && error.completedSteps === 0);
  assert.equal(executions, 1);
});

test('release failure after a confirmed provider effect preserves success and reports cleanup failure', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  let effectId = '';
  pool.on('connect', client => {
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (typeof args[0] === 'string' && args[0].includes('pg_advisory_unlock_shared')) {
        return Promise.reject(new Error('injected-effect-release-failure'));
      }
      return Reflect.apply(target, self, args);
    } });
  });
  try {
    const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000, effectAdapters: [{
      providerId: 'release-failure-provider',
      async execute(context) { effectId = context.effectId; return { receiptReference: 'release-failure-receipt' }; },
      async resolve() { return 'SUCCEEDED'; },
    }] });
    await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers: ['release-failure-provider'] }), error =>
      error instanceof AuthorizedEffectStepsError
        && error.phase === 'RELEASE'
        && error.outcome === 'SUCCEEDED'
        && error.completedSteps === 1
        && error.cleanupErrors.some(cleanup => cleanup instanceof Error && cleanup.message === 'injected-effect-release-failure'));
    assert.ok(effectId);
    assert.equal((await pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effectId])).rows[0]!.state, 'SUCCEEDED');
  } finally { await pool.end(); }
});

test('E04/C06: timeout signals the adapter, holds the permit, and records an unconfirmed late result UNKNOWN', async () => {
  const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 25 });
  let observedAbort = false;
  let settle!: () => void;
  let markProviderStarted!: () => void;
  let markAbortObserved!: () => void;
  const blocked = new Promise<void>(resolve => { settle = resolve; });
  const providerStarted = new Promise<void>(resolve => { markProviderStarted = resolve; });
  const abortObserved = new Promise<void>(resolve => { markAbortObserved = resolve; });
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'slow-provider',
    async execute({ signal }) {
      markProviderStarted();
      signal.addEventListener('abort', () => { observedAbort = true; markAbortObserved(); }, { once: true });
      await blocked;
      return { receiptReference: 'late-receipt' };
    },
    async resolve() { return 'SUCCEEDED'; },
  }] });
  const running = service.runAuthorizedEffectSteps({ actor, scope, providers: ['slow-provider', 'slow-provider'], stepTimeoutMs: 10 });
  await providerStarted;
  await Promise.race([abortObserved, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('provider deadline did not abort')), 1000))]);
  assert.equal(observedAbort, true);
  assert.equal(await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_effect WHERE provider_id='slow-provider' AND state='STARTED'").then(result => result.rows[0]!.n), 1);
  const ticket = await barrier.prepare(actor, { kind: 'MEMBERSHIP', targetId: tenantId, subjectId, expectedVersion: 1 }, async () => {});
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => {}), 'PENDING');
  settle();
  await assert.rejects(running, error => error instanceof AuthorizedEffectStepsError && error.reason === 'DEADLINE' && error.outcome === 'UNKNOWN' && error.completedSteps === 0);
  assert.equal(await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_effect WHERE provider_id='slow-provider'").then(result => result.rows[0]!.n), 1);
  assert.equal(await fixture.pool.query("SELECT state FROM foundation.security_effect WHERE provider_id='slow-provider'").then(result => result.rows[0]!.state), 'UNKNOWN');
  const effectId = await fixture.pool.query<{ id: string }>("SELECT id::text AS id FROM foundation.security_effect WHERE provider_id='slow-provider'").then(result => result.rows[0]!.id);
  assert.equal((await service.reconcileEffect(effectId)).status, 'SUCCEEDED');
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => {}), 'COMPLETE');
});

test('E04: resolve timeout retains the receipt as UNKNOWN and reconcile only queries the provider', async () => {
  let executions = 0;
  let resolutions = 0;
  let releaseResolve!: () => void;
  let markResolveStarted!: () => void;
  let markResolveAbort!: () => void;
  const pendingResolve = new Promise<void>(resolve => { releaseResolve = resolve; });
  const resolveStarted = new Promise<void>(resolve => { markResolveStarted = resolve; });
  const resolveAborted = new Promise<void>(resolve => { markResolveAbort = resolve; });
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'slow-resolve-provider',
    async execute({ effectId }) { executions++; return { receiptReference: `resolve-receipt:${effectId}` }; },
    async resolve(_effectId, _receipt, signal) {
      resolutions++;
      if (resolutions === 1) {
        assert.ok(signal);
        markResolveStarted();
        signal.addEventListener('abort', markResolveAbort, { once: true });
        if (signal.aborted) markResolveAbort();
        await pendingResolve;
        return 'SUCCEEDED';
      }
      return 'SUCCEEDED';
    },
  }] });
  const running = service.runAuthorizedEffectSteps({ actor, scope, providers: ['slow-resolve-provider'], stepTimeoutMs: 10 });
  await resolveStarted;
  await Promise.race([resolveAborted, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('resolve deadline did not abort')), 1000))]);
  releaseResolve();
  await assert.rejects(running, error => error instanceof AuthorizedEffectStepsError && error.reason === 'DEADLINE' && error.outcome === 'UNKNOWN');
  const effectId = await fixture.pool.query<{ id: string }>("SELECT id::text AS id FROM foundation.security_effect WHERE provider_id='slow-resolve-provider'").then(result => result.rows[0]!.id);
  const uncertain = await fixture.pool.query<{ state: string; receipt_reference: string }>('SELECT state,receipt_reference FROM foundation.security_effect WHERE id=$1', [effectId]);
  assert.equal(uncertain.rows[0]!.state, 'UNKNOWN');
  assert.equal(uncertain.rows[0]!.receipt_reference, `resolve-receipt:${effectId}`);
  assert.equal((await service.reconcileEffect(effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  assert.equal(resolutions, 2);
});

test('E05: providers are validated and snapshotted before the first permit', async () => {
  let executions = 0;
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'snapshot-provider',
    async execute({ effectId }) { executions++; return { receiptReference: effectId }; },
    async resolve() { return 'SUCCEEDED'; },
  }] });
  for (const providers of [[], Array(1001).fill('snapshot-provider'), ['unregistered-provider']]) {
    await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers }), /INVALID_INPUT/);
  }
  await assert.rejects(Reflect.apply(service.runAuthorizedEffectSteps, service, [null]), /INVALID_INPUT/);
  await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope: { ...scope, action: '*' }, providers: ['snapshot-provider'] }), /INVALID_INPUT/);
  assert.equal(executions, 0);
  const providers = ['snapshot-provider', 'snapshot-provider'];
  const running = service.runAuthorizedEffectSteps({ actor, scope, providers });
  providers.pop();
  assert.deepEqual(await running, { status: 'COMPLETED', steps: 2 });
  assert.equal(executions, 2);
});

test('C01: a committed membership revoke blocks the next effect step', async () => {
  const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 1000 });
  let executions = 0;
  let intentId = '';
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'revoked-provider',
    async execute({ effectId }) {
      executions++;
      if (executions === 1) intentId = (await barrier.prepare(actor, { kind: 'MEMBERSHIP', targetId: tenantId, subjectId, expectedVersion: 1 }, async () => {})).id;
      return { receiptReference: `receipt:${effectId}` };
    },
    async resolve() { return 'SUCCEEDED'; },
  }] });
  await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers: ['revoked-provider', 'revoked-provider'] }), error =>
    error instanceof AuthorizedEffectStepsError && error.code === 'SECURITY_PENDING' && error.completedSteps === 1 && error.stepIndex === 1);
  assert.equal(executions, 1);
  assert.equal(await barrier.finish(actor, intentId, async () => {}, async () => {}), 'COMPLETE');
});

test('C07: permit lock timeout is reported as non-retriable RETRYABLE_CONFLICT without executing the provider', async () => {
  const blocker = await fixture.pool.connect();
  await blocker.query('SELECT pg_advisory_lock(73002,1)');
  let executions = 0;
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 25, effectAdapters: [{
    providerId: 'lock-timeout-provider',
    async execute() { executions++; return { receiptReference: 'unused' }; },
    async resolve() { return 'SUCCEEDED'; },
  }] });
  try {
    await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers: ['lock-timeout-provider'] }), error =>
      error instanceof AuthorizedEffectStepsError && error.code === 'RETRYABLE_CONFLICT'
      && error.phase === 'ACQUIRE' && error.outcome === 'NOT_STARTED' && error.autoRetry === false
      && typeof error.cause === 'object' && error.cause !== null && 'code' in error.cause && error.cause.code === '55P03');
    assert.equal(executions, 0);
    assert.equal(await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_effect WHERE provider_id='lock-timeout-provider'").then(result => result.rows[0]!.n), 0);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock(73002,1)');
    blocker.release();
  }
});

test('C07: loss of the permit control connection records UNKNOWN and never replays execute', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  let client: PoolClient | undefined;
  pool.on('connect', connected => { client = connected; });
  let executions = 0;
  const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'disconnect-provider',
    async execute({ signal }) {
      executions++;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('provider observed permit connection loss')), { once: true });
        setImmediate(() => client!.emit('error', new Error('controlled permit connection loss')));
      });
    },
    async resolve() { return 'UNKNOWN'; },
  }] });
  try {
    await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers: ['disconnect-provider'] }), error =>
      error instanceof AuthorizedEffectStepsError && error.outcome === 'UNKNOWN' && error.effectId !== null);
    assert.equal(executions, 1);
    assert.equal(await pool.query("SELECT state FROM foundation.security_effect WHERE provider_id='disconnect-provider'").then(result => result.rows[0]!.state), 'UNKNOWN');
  } finally { await pool.end(); }
});

test('C07: cancellation after confirmed completion preserves that result and stops the next step', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  const controller = new AbortController();
  pool.on('connect', client => {
    const query = client.query.bind(client);
    client.query = (async (...args: Parameters<typeof client.query>) => {
      const result = await query(...args);
      if (typeof args[0] === 'string' && args[0].includes("SET state='SUCCEEDED'")) controller.abort(new Error('late cancel'));
      return result;
    }) as typeof client.query;
  });
  let executions = 0;
  const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'late-cancel-provider',
    async execute({ effectId }) { executions++; return { receiptReference: `late:${effectId}` }; },
    async resolve() { return 'SUCCEEDED'; },
  }] });
  try {
    await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers: ['late-cancel-provider', 'late-cancel-provider'], signal: controller.signal }), error =>
      error instanceof AuthorizedEffectStepsError && error.reason === 'CANCELLED' && error.outcome === 'SUCCEEDED' && error.completedSteps === 1 && error.stepIndex === 1);
    assert.equal(executions, 1);
    assert.equal(await pool.query("SELECT state FROM foundation.security_effect WHERE provider_id='late-cancel-provider'").then(result => result.rows[0]!.state), 'SUCCEEDED');
  } finally { await pool.end(); }
});
