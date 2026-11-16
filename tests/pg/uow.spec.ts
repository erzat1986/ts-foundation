import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPgFixture } from './fixture.js';
import { PgUnitOfWork, PgIdempotencyStore, PgWorkflowStore } from '../../packages/tenant-postgres/src/index.js';

const fixture = await createPgFixture();
const pool = fixture.pool;
const uow = new PgUnitOfWork(pool);
const base = { id: 'root', parentId: null, name: 'Root', localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED', version: 1 } as const;
const audit = { eventId: 'e1', aggregateId: 'root', aggregateVersion: 1, actorId: 'subject', action: 'create', requestId: 'request', occurredAt: '2026-01-01T00:00:00Z' };
const outbox = { eventId: 'e1', aggregateId: 'root', aggregateVersion: 1, type: 'tenant.created', payload: { tenantId: 'root' }, occurredAt: audit.occurredAt };
after(() => fixture.close());

test('T29/T31 rollback removes tenant, audit and outbox; commit stores all three', async () => {
  await assert.rejects(uow.transaction(async tx => {
    await tx.tenants.insert(base); await tx.appendAudit(audit); await tx.appendOutbox(outbox); throw new Error('injected');
  }), /injected/);
  for (const table of ['tenant', 'audit', 'outbox']) assert.equal((await pool.query(`SELECT count(*)::int AS n FROM foundation.${table}`)).rows[0].n, 0);
  await uow.transaction(async tx => { await tx.tenants.insert(base); await tx.appendAudit(audit); await tx.appendOutbox(outbox); });
  for (const table of ['tenant', 'audit', 'outbox']) assert.equal((await pool.query(`SELECT count(*)::int AS n FROM foundation.${table}`)).rows[0].n, 1);
});
test('version conflict rolls back and released transaction cannot be used', async () => {
  let leaked: Parameters<Parameters<PgUnitOfWork['transaction']>[0]>[0] | undefined;
  await uow.transaction(async tx => { leaked = tx; assert.equal((await tx.tenants.get('root'))?.name, 'Root'); });
  await assert.rejects(leaked!.tenants.get('root'), /TRANSACTION_CLOSED/);
  await assert.rejects(uow.transaction(tx => tx.tenants.updateVersioned({ ...base, name: 'Wrong', version: 2 }, 99)), /VERSION_CONFLICT/);
  assert.equal(await uow.transaction(async tx => (await tx.tenants.get('root'))?.name), 'Root');
});
test('T30 same key has exactly one owner; mismatched payload cannot replay', async () => {
  const store = new PgIdempotencyStore(pool);
  const key = { subjectId: 's', scope: 'root', operation: 'create', key: 'same' };
  const claimed = await Promise.all(Array.from({ length: 5 }, () => store.claim(key, 'hash-one')));
  assert.equal(claimed.filter(x => x.status === 'CLAIMED').length, 1);
  assert.equal(claimed.filter(x => x.status === 'IN_PROGRESS').length, 4);
  const owner = claimed.find(x => x.status === 'CLAIMED')!;
  assert.equal(owner.status, 'CLAIMED');
  if (owner.status !== 'CLAIMED') throw new Error('Missing owner');
  await assert.rejects(store.complete(key, 'hash-one', 'wrong-owner', 'result-1'), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(store.claim(key, 'hash-two'), /IDEMPOTENCY_CONFLICT/);
  await store.complete(key, 'hash-one', owner.ownerToken, 'result-1');
  await store.complete(key, 'hash-one', owner.ownerToken, 'result-1');
  await assert.rejects(store.complete(key, 'hash-one', owner.ownerToken, 'different-result'), /IDEMPOTENCY_CONFLICT/);
  const replay = await store.claim(key, 'hash-one');
  assert.equal(replay.status, 'COMPLETE');
  if (replay.status === 'COMPLETE') assert.equal(replay.resultRef, 'result-1');
});
test('job lease grants one owner, expiry transfers ownership and fences the old worker', async () => {
  const store = new PgWorkflowStore(pool);
  await store.create({ id: 'job-1', tenantId: 'root', type: 'PROVISION' });
  const claims = await Promise.all([store.claim('job-1', 'worker-a', 60_000), store.claim('job-1', 'worker-b', 60_000)]);
  const owner = claims.find(x => x !== null)!;
  assert.equal(claims.filter(x => x !== null).length, 1);
  await store.checkpoint(owner, 'ALLOCATED');
  await pool.query("UPDATE foundation.workflow SET lease_until=clock_timestamp()-interval '1 second' WHERE id='job-1'");
  const next = (await store.claim('job-1', 'worker-c', 60_000))!;
  assert.ok(next.attempt > owner.attempt);
  await assert.rejects(store.checkpoint(owner, 'PUBLISHED'), /LEASE_LOST/);
  await store.checkpoint(next, 'VERIFIED');
});

test('supported PostgreSQL supplies UUID generation in pg_catalog without pgcrypto', async () => {
  const extension = await pool.query("SELECT count(*)::int AS n FROM pg_extension WHERE extname='pgcrypto'");
  assert.equal(extension.rows[0].n, 0);
  const builtin = await pool.query('SELECT pg_catalog.gen_random_uuid()::text AS id');
  assert.match(builtin.rows[0].id, /^[0-9a-f-]{36}$/);
});
