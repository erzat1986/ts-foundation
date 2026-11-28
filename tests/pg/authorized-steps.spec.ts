import { randomUUID } from 'node:crypto';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgBusinessPermitService, AuthorizedStepsError } from '@ts-foundation/tenant-postgres';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const subjectId = `steps-subject-${randomUUID()}`;
await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [subjectId]);
const session = (await fixture.pool.query<{ id: string }>(
  "INSERT INTO foundation.identity_session(subject_id,token_hash,expires_at,session_version) VALUES($1,$2,clock_timestamp()+interval '1 hour',1) RETURNING id::text AS id",
  [subjectId, randomUUID().replaceAll('-', '').padEnd(64, 'a')],
)).rows[0]!;
const actor = await new TenantContextFactory({
  async verify() { return { subjectId, sessionRef: session.id, identityVersion: 1, verifiedAt: new Date().toISOString() }; },
}, { async assertCanSelect() {} }).create('test-credential', 'steps-tenant');
const tenantId = 'steps-tenant';
const grantId = `steps-grant-${randomUUID()}`;
await fixture.pool.query('INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$1,\'ACTIVE\',\'READY\',\'SHARED\',1)', [tenantId]);
await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [tenantId, subjectId]);
await fixture.pool.query(
  "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
  [grantId, subjectId, tenantId],
);
const scope = { targetTenantId: tenantId, resource: 'reports', action: 'write' };
const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000 });
const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 1000 });

test('each bounded database step gets a fresh permit and stops on done', async () => {
  const effectIds: string[] = [];
  const result = await permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 3, step: async permit => {
    effectIds.push(permit.effectId);
    return permit.stepIndex === 2 ? { done: true, value: 'finished' } : { done: false };
  } });
  assert.deepEqual(result, { status: 'COMPLETED', steps: 3, value: 'finished' });
  assert.equal(new Set(effectIds).size, 3);
  const effects = await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=ANY($1::uuid[])', [effectIds]);
  assert.equal(effects.rowCount, 3);
  assert.ok(effects.rows.every(row => row.state === 'SUCCEEDED'));
});

test('step runner stops after reauthorization sees a committed revoke intent', async () => {
  let calls = 0;
  let failure: unknown;
  let ticketId = '';
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 3, step: async () => {
    calls++;
    ticketId = (await barrier.prepare(actor, { kind: 'MEMBERSHIP', targetId: tenantId, subjectId, expectedVersion: 1 }, async () => {})).id;
    const otherSubject = `steps-other-${randomUUID()}`;
    const otherTenant = `steps-other-tenant-${randomUUID()}`;
    const otherGrant = `steps-other-grant-${randomUUID()}`;
    await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [otherSubject]);
    const otherSession = (await fixture.pool.query<{ id: string }>(
      "INSERT INTO foundation.identity_session(subject_id,token_hash,expires_at,session_version) VALUES($1,$2,clock_timestamp()+interval '1 hour',1) RETURNING id::text AS id",
      [otherSubject, randomUUID().replaceAll('-', '').padEnd(64, 'b')],
    )).rows[0]!;
    const otherActor = await new TenantContextFactory({ async verify() {
      return { subjectId: otherSubject, sessionRef: otherSession.id, identityVersion: 1, verifiedAt: new Date().toISOString() };
    } }, { async assertCanSelect() {} }).create('other-credential', tenantId);
    await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$1,'ACTIVE','READY','SHARED',1)", [otherTenant]);
    await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [otherTenant]);
    await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [tenantId, otherSubject]);
    await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [otherTenant, subjectId]);
    await fixture.pool.query(
      "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
      [otherGrant, otherSubject, tenantId],
    );
    const sameSubjectOtherTenantGrant = `steps-other-tenant-grant-${randomUUID()}`;
    await fixture.pool.query(
      "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
      [sameSubjectOtherTenantGrant, subjectId, otherTenant],
    );
    const sameSubjectOtherTenantActor = await new TenantContextFactory({ async verify() {
      return { subjectId, sessionRef: session.id, identityVersion: 1, verifiedAt: new Date().toISOString() };
    } }, { async assertCanSelect() {} }).create('same-credential', otherTenant);
    assert.equal(await permits.runAuthorizedOperation(otherActor, scope, 'WRITE', async () => 'other-subject-same-tenant'), 'other-subject-same-tenant');
    assert.equal(await permits.runAuthorizedOperation(sameSubjectOtherTenantActor, { ...scope, targetTenantId: otherTenant }, 'WRITE', async () => 'same-subject-other-tenant'), 'same-subject-other-tenant');
    return { done: false };
  } }), error => { failure = error; return error instanceof AuthorizedStepsError && error.code === 'SECURITY_PENDING'; });
  assert.equal(calls, 1);
  assert.equal((failure as AuthorizedStepsError).stepIndex, 1);
  assert.equal((failure as AuthorizedStepsError).completedSteps, 1);
  assert.equal((failure as AuthorizedStepsError).outcome, 'NOT_STARTED');
  assert.equal(await barrier.finish(actor, ticketId, async () => {}, async () => {}), 'COMPLETE');
});

test('grant intent blocks only the revoked grant and allows an independent alternative grant', async () => {
  const alternativeId = `steps-alt-${randomUUID()}`;
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
    [alternativeId, subjectId, tenantId],
  );
  let calls = 0;
  let ticketId = '';
  const result = await permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 2, step: async ({ stepIndex }) => {
    calls++;
    if (stepIndex === 0) ticketId = (await barrier.prepare(actor, { kind: 'GRANT', targetId: grantId, expectedVersion: 1 }, async () => {})).id;
    if (stepIndex === 1) return { done: true as const, value: 'authorized-by-alternative' };
    return { done: false as const };
  } });
  assert.deepEqual(result, { status: 'COMPLETED', steps: 2, value: 'authorized-by-alternative' });
  assert.equal(calls, 2);
  assert.equal(await barrier.finish(actor, ticketId, async () => {}, async () => {}), 'COMPLETE');
});

test('grant revocation stops later steps when no alternative grant remains', async () => {
  const target = `steps-no-alt-${randomUUID()}`;
  const grant = `steps-no-alt-grant-${randomUUID()}`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$1,'ACTIVE','READY','SHARED',1)", [target]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [target]);
  await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [target, subjectId]);
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
    [grant, subjectId, target],
  );
  let calls = 0;
  let ticketId = '';
  let failure: unknown;
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope: { ...scope, targetTenantId: target }, kind: 'WRITE', maxSteps: 2, step: async () => {
    calls++;
    ticketId = (await barrier.prepare(actor, { kind: 'GRANT', targetId: grant, expectedVersion: 1 }, async () => {})).id;
    return { done: false };
  } }), error => {
    failure = error;
    return error instanceof AuthorizedStepsError && error.completedSteps === 1;
  });
  assert.equal(calls, 1);
  assert.equal((failure as AuthorizedStepsError).outcome, 'NOT_STARTED');
  assert.equal(await barrier.finish(actor, ticketId, async () => {}, async query => {
    await query("UPDATE foundation.access_grant SET state='REVOKED',version=version+1 WHERE id=$1", [grant]);
  }), 'COMPLETE');
});

test('runner honors exact step budget and rejects malformed results without claiming success', async () => {
  const budgetTenant = `budget-${randomUUID()}`;
  await fixture.pool.query('INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$1,\'ACTIVE\',\'READY\',\'SHARED\',1)', [budgetTenant]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [budgetTenant]);
  await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [budgetTenant, subjectId]);
  const budgetGrant = `budget-grant-${randomUUID()}`;
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
    [budgetGrant, subjectId, budgetTenant],
  );
  const calls = { count: 0 };
  const limited = await permits.runAuthorizedSteps({ actor, scope: { ...scope, targetTenantId: budgetTenant }, kind: 'WRITE', maxSteps: 2,
    step: async () => { calls.count++; return { done: false }; }, });
  assert.deepEqual(limited, { status: 'LIMIT_REACHED', steps: 2 });
  assert.equal(calls.count, 2);
  let finalStepCalls = 0;
  const finalStep = await permits.runAuthorizedSteps({ actor, scope: { ...scope, targetTenantId: budgetTenant }, kind: 'WRITE', maxSteps: 2,
    step: async ({ stepIndex }) => {
      finalStepCalls++;
      return stepIndex === 1 ? { done: true as const, value: 'last-budget-step' } : { done: false as const };
    }, });
  assert.deepEqual(finalStep, { status: 'COMPLETED', steps: 2, value: 'last-budget-step' });
  assert.equal(finalStepCalls, 2);

  const malformedResults: unknown[] = [null, {}, { done: 'yes', value: 1 }, { done: true }, { done: false, extra: true }];
  for (const malformedResult of malformedResults) {
    let failure: unknown;
    await assert.rejects(permits.runAuthorizedSteps({ actor, scope: { ...scope, targetTenantId: budgetTenant }, kind: 'WRITE', maxSteps: 2,
      step: async () => malformedResult as never, }), error => {
      failure = error;
      return error instanceof AuthorizedStepsError && error.phase === 'VALIDATE' && error.reason === 'INVALID_RESULT';
    });
    assert.equal((failure as AuthorizedStepsError).outcome, 'UNKNOWN');
    assert.equal((failure as AuthorizedStepsError).completedSteps, 0);
    assert.equal((failure as AuthorizedStepsError).autoRetry, false);
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [(failure as AuthorizedStepsError).effectId])).rows[0]!.state, 'UNKNOWN');
  }
});

test('one completed step returning undefined is distinguishable from no result', async () => {
  const result = await permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 4, step: async () => ({ done: true, value: undefined }) });
  assert.equal(result.status, 'COMPLETED');
  if (result.status !== 'COMPLETED') assert.fail('expected completed result');
  assert.equal(result.steps, 1);
  assert.equal(Object.hasOwn(result, 'value'), true);
  assert.equal(result.value, undefined);
});

test('invalid step limits are rejected before any callback or effect registration', async () => {
  const before = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.security_effect')).rows[0]!.n;
  for (const maxSteps of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1001, Number.MAX_SAFE_INTEGER]) {
    let called = false;
    await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps, step: async () => {
      called = true; return { done: true, value: undefined };
    } }), /INVALID_INPUT/);
    assert.equal(called, false);
  }
  for (const options of [
    { kind: 'WRITE', maxSteps: undefined, stepTimeoutMs: 10, signal: undefined },
    { kind: 'EFFECT', maxSteps: 1, stepTimeoutMs: 10, signal: undefined },
    { kind: 'WRITE', maxSteps: 1, stepTimeoutMs: 30_001, signal: undefined },
    { kind: 'WRITE', maxSteps: 1, stepTimeoutMs: 0, signal: undefined },
    { kind: 'WRITE', maxSteps: 1, stepTimeoutMs: 1, signal: {} },
  ]) {
    await assert.rejects(permits.runAuthorizedSteps({ ...options, actor, scope, step: async () => ({ done: true, value: undefined }) } as never), /INVALID_INPUT/);
  }
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 1, step: null } as never), /INVALID_INPUT/);
  for (const malformed of [null, undefined, 0, 'invalid']) {
    await assert.rejects(permits.runAuthorizedSteps(malformed as never), /INVALID_INPUT/);
  }
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope: null } as never), /INVALID_INPUT/);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.security_effect')).rows[0]!.n, before);
  const upperBoundary = await permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 1000, stepTimeoutMs: 30_000,
    step: async () => ({ done: true, value: undefined }), });
  assert.deepEqual(upperBoundary, { status: 'COMPLETED', steps: 1, value: undefined });
  const shortDeadline = new AbortController();
  shortDeadline.abort();
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 1, stepTimeoutMs: 1, signal: shortDeadline.signal,
    step: async () => ({ done: true, value: undefined }), }), /UNKNOWN_EFFECT/);
});

test('pre-aborted caller signal prevents permit acquisition and callback execution', async () => {
  const before = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.security_effect')).rows[0]!.n;
  const controller = new AbortController();
  controller.abort(new Error('already-cancelled'));
  let called = false;
  let failure: unknown;
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 1, signal: controller.signal,
    step: async () => { called = true; return { done: true, value: undefined }; }, }), error => {
    failure = error;
    return error instanceof AuthorizedStepsError && error.phase === 'ACQUIRE' && error.outcome === 'NOT_STARTED' && error.reason === 'CANCELLED';
  });
  assert.equal(called, false);
  assert.equal((failure as AuthorizedStepsError).effectId, null);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.security_effect')).rows[0]!.n, before);
});

test('cancellation while acquiring a permit records a known unstarted effect and skips callback', async () => {
  let connectEntered!: () => void;
  let continueConnect!: () => void;
  const entered = new Promise<void>(resolve => { connectEntered = resolve; });
  const gate = new Promise<void>(resolve => { continueConnect = resolve; });
  const delayedPool = new Proxy(fixture.pool, { get(target, key, receiver) {
    if (key === 'connect') return async () => { connectEntered(); await gate; return target.connect(); };
    const value = Reflect.get(target, key, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const controller = new AbortController();
  const service = new PgBusinessPermitService(delayedPool, { lockTimeoutMs: 1000 });
  let called = false;
  const running = service.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 1, signal: controller.signal,
    step: async () => { called = true; return { done: true, value: undefined }; }, });
  await entered;
  controller.abort(new Error('cancel-during-acquire'));
  continueConnect();
  let failure: unknown;
  await assert.rejects(running, error => {
    failure = error;
    return error instanceof AuthorizedStepsError && error.phase === 'ACQUIRE' && error.outcome === 'NOT_STARTED';
  });
  assert.equal(called, false);
  assert.ok((failure as AuthorizedStepsError).effectId);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [(failure as AuthorizedStepsError).effectId])).rows[0]!.state, 'FAILED');
});

test('step runner snapshots caller options and scope before the first await', async () => {
  const mutableScope = { ...scope };
  const mutable: {
    actor: typeof actor; scope: { targetTenantId: string; resource: string; action: string }; kind: 'WRITE' | 'READ'; maxSteps: number;
    step: (context: { stepIndex: number }) => Promise<{ done: false } | { done: true; value: string }>;
  } = {
    actor, scope: mutableScope, kind: 'WRITE', maxSteps: 2,
    step: async ({ stepIndex }) => {
      if (stepIndex === 0) {
        mutableScope.targetTenantId = 'changed-target';
        mutableScope.resource = 'changed';
        mutableScope.action = 'read';
        mutable.scope = { targetTenantId: 'changed-target', resource: 'changed', action: 'read' };
        mutable.maxSteps = 1;
        mutable.kind = 'READ';
        mutable.step = async () => ({ done: true, value: 'replacement' });
        return { done: false as const };
      }
      return { done: true as const, value: 'snapshot' };
    },
  };
  const result = await permits.runAuthorizedSteps(mutable);
  assert.deepEqual(result, { status: 'COMPLETED', steps: 2, value: 'snapshot' });
});

test('a failed step stops without replay and reports its effect as unknown', async () => {
  let calls = 0;
  let failure: unknown;
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 3, step: async () => {
    calls++;
    throw new Error('business-step-failed');
  } }), error => {
    failure = error;
    return error instanceof AuthorizedStepsError && error.phase === 'EXECUTE' && error.outcome === 'UNKNOWN';
  });
  assert.equal(calls, 1);
  assert.equal((failure as AuthorizedStepsError).completedSteps, 0);
  assert.equal((failure as AuthorizedStepsError).autoRetry, false);
  const cause = (failure as AuthorizedStepsError).cause;
  assert.ok(cause instanceof Error);
  assert.equal(cause.message, 'business-step-failed');
});

test('late cancellation after a confirmed step preserves success and blocks the next step', async () => {
  const controller = new AbortController();
  let calls = 0;
  let failure: unknown;
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 3, signal: controller.signal, step: async () => {
    calls++;
    controller.abort(new Error('caller-cancelled'));
    return { done: false };
  } }), error => {
    failure = error;
    return error instanceof AuthorizedStepsError;
  });
  assert.equal(calls, 1);
  assert.equal((failure as AuthorizedStepsError).phase, 'BETWEEN_STEPS');
  assert.equal((failure as AuthorizedStepsError).reason, 'CANCELLED');
  assert.equal((failure as AuthorizedStepsError).outcome, 'SUCCEEDED');
  assert.equal((failure as AuthorizedStepsError).completedSteps, 1);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [(failure as AuthorizedStepsError).effectId])).rows[0]!.state, 'SUCCEEDED');
});

test('release failure reports confirmed success without counting the uncleared step', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  pool.on('connect', client => {
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (typeof args[0] === 'string' && args[0].includes('pg_advisory_unlock_shared')) return Promise.reject(new Error('injected-step-release-failure'));
      return Reflect.apply(target, self, args);
    } });
  });
  try {
    const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000 });
    let failure: unknown;
    await assert.rejects(service.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 2,
      step: async () => ({ done: true, value: 'committed' }), }), error => {
      failure = error;
      return error instanceof AuthorizedStepsError && error.phase === 'RELEASE' && error.outcome === 'SUCCEEDED';
    });
    assert.equal((failure as AuthorizedStepsError).completedSteps, 0);
    assert.equal((failure as AuthorizedStepsError).cleanupErrors.length, 1);
    assert.equal((await pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [(failure as AuthorizedStepsError).effectId])).rows[0]!.state, 'SUCCEEDED');
  } finally { await pool.end(); }
});

test('a later step rollback preserves prior commits and is never replayed', async () => {
  const journal = await fixture.pool.connect();
  await journal.query('CREATE TEMP TABLE authorized_step_journal(step integer PRIMARY KEY)');
  let calls = 0;
  let failure: unknown;
  try {
    await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 3, step: async ({ stepIndex }) => {
      calls++;
      await journal.query('BEGIN');
      await journal.query('INSERT INTO authorized_step_journal(step) VALUES($1)', [stepIndex]);
      if (stepIndex === 0) {
        await journal.query('COMMIT');
        return { done: false };
      }
      await journal.query('ROLLBACK');
      throw new Error('step-two-rolled-back');
    } }), error => {
      failure = error;
      return error instanceof AuthorizedStepsError && error.phase === 'EXECUTE' && error.outcome === 'UNKNOWN';
    });
    assert.equal(calls, 2);
    assert.equal((failure as AuthorizedStepsError).completedSteps, 1);
    assert.deepEqual((await journal.query('SELECT step FROM authorized_step_journal ORDER BY step')).rows.map(row => row.step), [0]);
  } finally { journal.release(); }
});

test('original step cause stays primary when UNKNOWN recording and release also fail', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  pool.on('connect', client => {
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (typeof args[0] === 'string' && (args[0].includes("SET state='UNKNOWN'") || args[0].includes('pg_advisory_unlock_shared'))) {
        return Promise.reject(new Error(args[0].includes("SET state='UNKNOWN'") ? 'injected-unknown-write-failure' : 'injected-step-release-failure'));
      }
      return Reflect.apply(target, self, args);
    } });
  });
  try {
    const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000 });
    let failure: unknown;
    await assert.rejects(service.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 2,
      step: async () => { throw new Error('original-step-failure'); }, }), error => {
      failure = error;
      return error instanceof AuthorizedStepsError && error.phase === 'EXECUTE' && error.outcome === 'UNKNOWN';
    });
    const error = failure as AuthorizedStepsError;
    assert.ok(error.cause instanceof Error);
    assert.equal(error.cause.message, 'original-step-failure');
    assert.equal(error.cleanupErrors.length, 2);
    assert.equal(error.autoRetry, false);
  } finally { await pool.end(); }
});

test('A08 committed business work stays visible but a failed effect completion is UNKNOWN', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  pool.on('connect', client => {
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (typeof args[0] === 'string' && args[0].includes("SET state='SUCCEEDED'")) {
        return Promise.reject(new Error('injected-effect-completion-failure'));
      }
      return Reflect.apply(target, self, args);
    } });
  });
  const journal = await fixture.pool.connect();
  await journal.query('CREATE TEMP TABLE authorized_step_a08(value text)');
  try {
    let failure: unknown;
    await assert.rejects(new PgBusinessPermitService(pool, { lockTimeoutMs: 1000 }).runAuthorizedSteps({
      actor, scope, kind: 'WRITE', maxSteps: 1,
      step: async () => {
        await journal.query('BEGIN');
        await journal.query("INSERT INTO authorized_step_a08(value) VALUES('committed-before-effect-completion')");
        await journal.query('COMMIT');
        return { done: true, value: 'committed' };
      },
    }), error => {
      failure = error;
      return error instanceof AuthorizedStepsError && error.phase === 'COMPLETE'
        && error.outcome === 'UNKNOWN' && error.effectId !== null;
    });
    const error = failure as AuthorizedStepsError;
    assert.equal(error.autoRetry, false);
    assert.equal(error.cause instanceof Error ? error.cause.message : '', 'injected-effect-completion-failure');
    assert.equal((await journal.query('SELECT value FROM authorized_step_a08')).rows[0]!.value, 'committed-before-effect-completion');
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [error.effectId])).rows[0]!.state, 'UNKNOWN');
  } finally {
    journal.release();
    await pool.end();
  }
});

test('A11 acquire denial is NOT_STARTED and commit-response loss stays UNKNOWN with its effectId', async () => {
  let deniedCalls = 0;
  const deniedScope = { ...scope, resource: `a11-denied-${randomUUID()}` };
  let denied: unknown;
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope: deniedScope, kind: 'WRITE', maxSteps: 1, step: async () => {
    deniedCalls++;
    return { done: true, value: 'must-not-run' };
  } }), error => {
    denied = error;
    return error instanceof AuthorizedStepsError;
  });
  assert.ok(denied instanceof AuthorizedStepsError);
  assert.equal((denied as AuthorizedStepsError).phase, 'ACQUIRE');
  assert.equal((denied as AuthorizedStepsError).outcome, 'NOT_STARTED');
  assert.match((denied as AuthorizedStepsError).effectId ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(deniedCalls, 0);
  assert.equal((denied as AuthorizedStepsError).code, 'FORBIDDEN');
  assert.equal((await fixture.pool.query('SELECT id FROM foundation.security_effect WHERE target_tenant_id=$1 AND resource=$2', [tenantId, deniedScope.resource])).rowCount, 0);

  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  pool.on('connect', client => {
    let loseCommitResponse = true;
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (args[0] === 'COMMIT' && loseCommitResponse) {
        loseCommitResponse = false;
        return Reflect.apply(target, self, args).then(() => { throw new Error('step-acquire-commit-response-lost'); });
      }
      return Reflect.apply(target, self, args);
    } });
  });
  try {
    let calls = 0;
    let uncertain: unknown;
    await assert.rejects(new PgBusinessPermitService(pool, { lockTimeoutMs: 1000 }).runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 1, step: async () => {
      calls++;
      return { done: true, value: 'must-not-run' };
    } }), error => {
      uncertain = error;
      return error instanceof AuthorizedStepsError && error.phase === 'ACQUIRE'
        && error.outcome === 'UNKNOWN' && error.effectId !== null;
    });
    const error = uncertain as AuthorizedStepsError;
    assert.equal(calls, 0);
    assert.equal(error.autoRetry, false);
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [error.effectId])).rows[0]!.state, 'STARTED');
    await fixture.pool.query('DELETE FROM foundation.security_effect WHERE id=$1', [error.effectId]);
  } finally { await pool.end(); }
});

test('step deadline signals cooperatively and retains the permit until the callback settles', async () => {
  const deadlineTenant = `steps-deadline-${randomUUID()}`;
  const deadlineGrant = `steps-deadline-grant-${randomUUID()}`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$1,'ACTIVE','READY','SHARED',1)", [deadlineTenant]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [deadlineTenant]);
  await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [deadlineTenant, subjectId]);
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
    [deadlineGrant, subjectId, deadlineTenant],
  );
  const deadlineActor = await new TenantContextFactory({ async verify() {
    return { subjectId, sessionRef: session.id, identityVersion: 1, verifiedAt: new Date().toISOString() };
  } }, { async assertCanSelect() {} }).create('deadline-credential', deadlineTenant);
  let entered!: () => void;
  let settle!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { settle = resolve; });
  let signal!: AbortSignal;
  let calls = 0;
  let failure: unknown;
  const running = permits.runAuthorizedSteps({ actor: deadlineActor, scope: { ...scope, targetTenantId: deadlineTenant }, kind: 'WRITE', maxSteps: 2, stepTimeoutMs: 10, step: async context => {
    calls++;
    signal = context.signal;
    entered();
    await held;
    return { done: false };
  } });
  await started;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(signal.aborted, true);
  const ticketId = (await barrier.prepare(deadlineActor, { kind: 'MEMBERSHIP', targetId: deadlineTenant, subjectId, expectedVersion: 1 }, async () => {})).id;
  assert.equal(await barrier.finish(deadlineActor, ticketId, async () => {}, async () => {}), 'PENDING');
  settle();
  await assert.rejects(running, error => {
    failure = error;
    return error instanceof AuthorizedStepsError && error.reason === 'DEADLINE';
  });
  assert.equal(calls, 1);
  assert.equal((failure as AuthorizedStepsError).phase, 'BETWEEN_STEPS');
  assert.equal((failure as AuthorizedStepsError).outcome, 'SUCCEEDED');
  assert.equal((failure as AuthorizedStepsError).completedSteps, 1);
  assert.equal(await barrier.finish(deadlineActor, ticketId, async () => {}, async () => {}), 'COMPLETE');
});

test('C07 lock timeout maps to retryable conflict without starting a database step', async () => {
  const lockHolder = await fixture.pool.connect();
  await lockHolder.query('SELECT pg_advisory_lock(73002,1)');
  let calls = 0;
  let failure: unknown;
  try {
    await assert.rejects(new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 25 }).runAuthorizedSteps({
      actor, scope, kind: 'WRITE', maxSteps: 1,
      step: async () => { calls++; return { done: true, value: 'must-not-run' }; },
    }), error => {
      failure = error;
      return error instanceof AuthorizedStepsError && error.code === 'RETRYABLE_CONFLICT'
        && error.phase === 'ACQUIRE' && error.outcome === 'NOT_STARTED';
    });
  } finally {
    await lockHolder.query('SELECT pg_advisory_unlock(73002,1)');
    lockHolder.release();
  }
  const error = failure as AuthorizedStepsError;
  assert.equal(calls, 0);
  assert.equal((error.cause as { code?: string }).code, '55P03');
  assert.equal(error.autoRetry, false);
  assert.equal((await fixture.pool.query('SELECT id FROM foundation.security_effect WHERE id=$1', [error.effectId])).rowCount, 0);
});

test('C07 connection error during a step prevents success and stops the sequence', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  try {
    const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000 });
    let calls = 0;
    let failure: unknown;
    await assert.rejects(service.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 2, step: async ({ effectId, signal }) => {
      calls++;
      const pid = (await fixture.pool.query<{ backend_pid: number }>(
        'SELECT backend_pid FROM foundation.security_effect WHERE id=$1', [effectId],
      )).rows[0]!.backend_pid;
      const aborted = new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      assert.equal((await fixture.pool.query<{ terminated: boolean }>(
        'SELECT pg_terminate_backend($1) AS terminated', [pid],
      )).rows[0]!.terminated, true);
      await aborted;
      return { done: false };
    } }), error => {
      failure = error;
      return error instanceof AuthorizedStepsError && error.code === 'UNKNOWN_EFFECT'
        && error.outcome === 'UNKNOWN';
    });
    const error = failure as AuthorizedStepsError;
    assert.equal(error.phase, 'COMPLETE');
    assert.equal(calls, 1);
    assert.equal(error.autoRetry, false);
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [error.effectId])).rows[0]!.state, 'UNKNOWN');
  } finally { await pool.end(); }
});

test('untrusted copied contexts fail while the original factory context remains usable', async () => {
  const before = (await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.security_effect')).rows[0]!.n;
  let forgedCalls = 0;
  await assert.rejects(permits.runAuthorizedSteps({ actor: structuredClone(actor), scope, kind: 'WRITE', maxSteps: 1,
    step: async () => { forgedCalls++; return { done: true, value: undefined }; }, }), /UNTRUSTED_CONTEXT/);
  assert.equal(forgedCalls, 0);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.security_effect')).rows[0]!.n, before);
  const trustedResult = await permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 1,
    step: async () => ({ done: true, value: 'trusted' }), });
  assert.deepEqual(trustedResult, { status: 'COMPLETED', steps: 1, value: 'trusted' });
});

test('session expiry and identity disable between steps stop later business callbacks', async () => {
  let sessionCalls = 0;
  let sessionFailure: unknown;
  await assert.rejects(permits.runAuthorizedSteps({ actor, scope, kind: 'WRITE', maxSteps: 2, step: async () => {
    sessionCalls++;
    await fixture.pool.query('UPDATE foundation.identity_session SET expires_at=clock_timestamp()-interval \'1 second\' WHERE id=$1', [session.id]);
    return { done: false };
  } }), error => {
    sessionFailure = error;
    return error instanceof AuthorizedStepsError && error.code === 'UNAUTHENTICATED';
  });
  assert.equal(sessionCalls, 1);
  assert.equal((sessionFailure as AuthorizedStepsError).completedSteps, 1);

  const disabledSubject = `steps-disabled-${randomUUID()}`;
  const disabledTenant = `steps-disabled-tenant-${randomUUID()}`;
  const disabledGrant = `steps-disabled-grant-${randomUUID()}`;
  await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [disabledSubject]);
  const disabledSession = (await fixture.pool.query<{ id: string }>(
    "INSERT INTO foundation.identity_session(subject_id,token_hash,expires_at,session_version) VALUES($1,$2,clock_timestamp()+interval '1 hour',1) RETURNING id::text AS id",
    [disabledSubject, randomUUID().replaceAll('-', '').padEnd(64, 'c')],
  )).rows[0]!;
  const disabledActor = await new TenantContextFactory({ async verify() {
    return { subjectId: disabledSubject, sessionRef: disabledSession.id, identityVersion: 1, verifiedAt: new Date().toISOString() };
  } }, { async assertCanSelect() {} }).create('disabled-credential', disabledTenant);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$1,'ACTIVE','READY','SHARED',1)", [disabledTenant]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [disabledTenant]);
  await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [disabledTenant, disabledSubject]);
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
    [disabledGrant, disabledSubject, disabledTenant],
  );
  let disabledCalls = 0;
  let disabledFailure: unknown;
  await assert.rejects(permits.runAuthorizedSteps({ actor: disabledActor, scope: { ...scope, targetTenantId: disabledTenant }, kind: 'WRITE', maxSteps: 2, step: async () => {
    disabledCalls++;
    await fixture.pool.query('UPDATE foundation.identity_subject SET enabled=false WHERE id=$1', [disabledSubject]);
    return { done: false };
  } }), error => {
    disabledFailure = error;
    return error instanceof AuthorizedStepsError && error.code === 'UNAUTHENTICATED';
  });
  assert.equal(disabledCalls, 1);
  assert.equal((disabledFailure as AuthorizedStepsError).completedSteps, 1);
});
