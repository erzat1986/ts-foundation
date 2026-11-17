import { randomUUID } from 'node:crypto';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { AuthorizedEffectStepsError, PgBusinessPermitService } from '@ts-foundation/tenant-postgres';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const subjectId = `chunk-subject-${randomUUID()}`;
await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [subjectId]);
const session = (await fixture.pool.query<{ id: string }>(
  "INSERT INTO foundation.identity_session(subject_id,token_hash,expires_at,session_version) VALUES($1,$2,clock_timestamp()+interval '1 hour',1) RETURNING id::text AS id",
  [subjectId, randomUUID().replaceAll('-', '').padEnd(64, 'a')],
)).rows[0]!;
const actor = await new TenantContextFactory({
  async verify() { return { subjectId, sessionRef: session.id, identityVersion: 1, verifiedAt: new Date().toISOString() }; },
}, { async assertCanSelect() {} }).create('chunk-credential', 'chunk-tenant');
const tenantId = 'chunk-tenant';
const grantId = `chunk-grant-${randomUUID()}`;
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$1,'ACTIVE','READY','SHARED',1)", [tenantId]);
await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [tenantId, subjectId]);
await fixture.pool.query(
  "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'stream',ARRAY['write'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)",
  [grantId, subjectId, tenantId],
);
const scope = { targetTenantId: tenantId, resource: 'stream', action: 'write' };

test('B01: three bounded chunks are read and sent only within their individual EFFECT permits', async () => {
  const chunks = ['first', 'second', 'third'];
  const reads: string[] = [];
  const sends: string[] = [];
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'chunk-provider',
    async execute({ effectId, signal }) {
      assert.equal(signal.aborted, false);
      const chunk = chunks[reads.length];
      assert.ok(chunk);
      reads.push(chunk);
      sends.push(`${chunk}:${effectId}`);
      return { receiptReference: `accepted:${chunk}:${effectId}` };
    },
    async resolve(effectId, receipt) {
      assert.match(receipt ?? '', new RegExp(`^accepted:(first|second|third):${effectId}$`));
      return 'SUCCEEDED';
    },
  }] });
  const result = await service.runAuthorizedEffectSteps({ actor, scope, providers: ['chunk-provider', 'chunk-provider', 'chunk-provider'] });
  assert.deepEqual(result, { status: 'COMPLETED', steps: 3 });
  assert.deepEqual(reads, chunks);
  assert.equal(new Set(sends.map(item => item.slice(item.lastIndexOf(':') + 1))).size, 3);
  const effects = await fixture.pool.query<{ state: string; receipt_reference: string }>(
    "SELECT state,receipt_reference FROM foundation.security_effect WHERE provider_id='chunk-provider'",
  );
  assert.equal(effects.rowCount, 3);
  assert.ok(effects.rows.every(row => row.state === 'SUCCEEDED'));
  assert.deepEqual(effects.rows.map(row => row.receipt_reference.split(':')[1]).sort(), [...chunks].sort());
});

test('B02: a committed revoke blocks the next chunk before its cursor is read or sent', async () => {
  const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 1000 });
  const chunks = ['first', 'second'];
  const reads: string[] = [];
  const sends: string[] = [];
  let intentId = '';
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'revoke-chunk-provider',
    async execute({ effectId }) {
      const chunk = chunks[reads.length]!;
      reads.push(chunk);
      sends.push(`${chunk}:${effectId}`);
      if (reads.length === 1) intentId = (await barrier.prepare(actor, { kind: 'MEMBERSHIP', targetId: tenantId, subjectId, expectedVersion: 1 }, async () => {})).id;
      return { receiptReference: `accepted:${chunk}:${effectId}` };
    },
    async resolve() { return 'SUCCEEDED'; },
  }] });
  await assert.rejects(service.runAuthorizedEffectSteps({ actor, scope, providers: ['revoke-chunk-provider', 'revoke-chunk-provider'] }), error =>
    error instanceof AuthorizedEffectStepsError && error.code === 'SECURITY_PENDING' && error.completedSteps === 1 && error.stepIndex === 1);
  assert.deepEqual(reads, ['first']);
  assert.equal(sends.length, 1);
  assert.equal(await barrier.finish(actor, intentId, async () => {}, async () => {}), 'COMPLETE');
});

test('B03: an in-flight chunk keeps revoke pending until its receipt is reconciled', async () => {
  const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 25 });
  let intentId = '';
  let signalIntentReady!: () => void;
  const intentReady = new Promise<void>(resolve => { signalIntentReady = resolve; });
  let releaseResolve!: () => void;
  const resolving = new Promise<void>(resolve => { releaseResolve = resolve; });
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let sends = 0;
  let reads = 0;
  let resolves = 0;
  const service = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'pending-chunk-provider',
    async execute({ effectId }) {
      reads++;
      sends++;
      intentId = (await barrier.prepare(actor, { kind: 'MEMBERSHIP', targetId: tenantId, subjectId, expectedVersion: 1 }, async () => {})).id;
      signalIntentReady();
      return { receiptReference: `accepted:${effectId}` };
    },
    async resolve() { resolves++; if (resolves === 1) await resolving; return resolution; },
  }] });
  const running = service.runAuthorizedEffectSteps({ actor, scope, providers: ['pending-chunk-provider', 'pending-chunk-provider'] });
  await intentReady;
  assert.equal(await barrier.finish(actor, intentId, async () => {}, async () => {}), 'PENDING');
  releaseResolve();
  let effectId = '';
  await assert.rejects(running, error => {
    if (error instanceof AuthorizedEffectStepsError) effectId = error.effectId ?? '';
    return error instanceof AuthorizedEffectStepsError && error.outcome === 'UNKNOWN' && error.stepIndex === 0;
  });
  assert.equal(await barrier.finish(actor, intentId, async () => {}, async () => {}), 'PENDING');
  resolution = 'SUCCEEDED';
  assert.equal((await service.reconcileEffect(effectId)).status, 'SUCCEEDED');
  assert.equal(await barrier.finish(actor, intentId, async () => {}, async () => {}), 'COMPLETE');
  assert.equal(reads, 1);
  assert.equal(sends, 1);
  assert.equal(resolves, 2);
});

test('B04: caller disconnect stops later chunks; a bare local write without a queryable receipt stays UNKNOWN', async () => {
  const controller = new AbortController();
  let executions = 0;
  let signalStarted!: () => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const disconnected = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'disconnect-chunk-provider',
    async execute({ signal }) {
      executions++;
      signalStarted();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('client disconnected')), { once: true }));
    },
    async resolve() { return 'SUCCEEDED'; },
  }] });
  const running = disconnected.runAuthorizedEffectSteps({ actor, scope, providers: ['disconnect-chunk-provider', 'disconnect-chunk-provider'], signal: controller.signal });
  await started;
  controller.abort(new Error('caller disconnected'));
  await assert.rejects(running, error => error instanceof AuthorizedEffectStepsError && error.reason === 'CANCELLED' && error.outcome === 'UNKNOWN');
  assert.equal(executions, 1);

  let localWrites = 0;
  const noReceipt = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000, effectAdapters: [{
    providerId: 'bare-socket-provider',
    async execute() { localWrites++; return { receiptReference: '' }; },
    async resolve() { return 'SUCCEEDED'; },
  }] });
  await assert.rejects(noReceipt.runAuthorizedEffectSteps({ actor, scope, providers: ['bare-socket-provider', 'bare-socket-provider'] }), error =>
    error instanceof AuthorizedEffectStepsError && error.outcome === 'UNKNOWN' && error.stepIndex === 0);
  assert.equal(localWrites, 1);
  assert.equal(await fixture.pool.query("SELECT state FROM foundation.security_effect WHERE provider_id='bare-socket-provider'").then(result => result.rows[0]!.state), 'UNKNOWN');
});
