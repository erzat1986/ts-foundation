import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
test('strict event contract rejects unknown payload fields before commit and rolls the transaction back', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `event-contract-${suffix}`;
  const eventId = `event-${suffix}`;
  await assert.rejects(uow.transaction(async tx => {
    await tx.tenants.insert({ ...base,id:tenantId,name:'Event contract' });
    await tx.appendAudit({ ...audit,eventId,aggregateId:tenantId,requestId:eventId });
    await tx.appendOutbox({ ...outbox,eventId,aggregateId:tenantId,payload:{ tenantId,password:'must-not-persist' } });
  }),/INVALID_INPUT/);
  for (const table of ['tenant','audit','outbox']) {
    const result = await pool.query(`SELECT count(*)::int AS n FROM foundation.${table} WHERE ${table === 'tenant' ? 'id' : 'event_id'}=$1`,
      [table === 'tenant' ? tenantId : eventId]);
    assert.equal(result.rows[0]?.n,0);
  }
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
test('request idempotency port rejects changed payloads and never takes over stale claims', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const key = { subjectId: `subject-${suffix}`, scope: 'tenant', operation: 'create', key: `key-${suffix}` };
  const firstHash = 'a'.repeat(64);
  await assert.rejects(uow.transaction(async tx => {
    const claim = await tx.idempotency!.claimIdempotency(key, firstHash);
    assert.equal(claim.status, 'CLAIMED');
    await tx.idempotency!.claimIdempotency(key, 'b'.repeat(64));
  }), /IDEMPOTENCY_CONFLICT/);

  const staleKey = { ...key, key: `stale-${suffix}` };
  await pool.query(`INSERT INTO foundation.idempotency(subject_id,scope,operation,key,input_hash,state)
    VALUES($1,$2,$3,$4,$5,'PENDING')`, [staleKey.subjectId, staleKey.scope, staleKey.operation, staleKey.key, firstHash]);
  try {
    const stale = await uow.transaction(tx => tx.idempotency!.claimIdempotency(staleKey, firstHash));
    assert.deepEqual(stale, { status: 'IN_PROGRESS' });
    const row = await pool.query<{ state: string; input_hash: string }>(
      'SELECT state,input_hash FROM foundation.idempotency WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4',
      [staleKey.subjectId, staleKey.scope, staleKey.operation, staleKey.key]);
    assert.deepEqual(row.rows, [{ state: 'PENDING', input_hash: firstHash }]);
  } finally {
    await pool.query('DELETE FROM foundation.idempotency WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4',
      [staleKey.subjectId, staleKey.scope, staleKey.operation, staleKey.key]);
  }
});
test('job lease grants one owner, expiry transfers ownership and fences the old worker', async () => {
  const store = new PgWorkflowStore(pool);
  // Seed a schema-valid workflow because the lease test targets claiming, not creation.
  await pool.query("INSERT INTO foundation.workflow(id,tenant_id,type,step) VALUES('job-1','root','TENANT_PURGE','CHECK_CHILDREN')");
  const claims = await Promise.all([store.claim('job-1', 'worker-a', 60_000), store.claim('job-1', 'worker-b', 60_000)]);
  const owner = claims.find(x => x !== null)!;
  assert.equal(claims.filter(x => x !== null).length, 1);
  await store.checkpoint(owner, 'CHECK_CHILDREN');
  await pool.query("UPDATE foundation.workflow SET lease_until=clock_timestamp()-interval '1 second' WHERE id='job-1'");
  const next = (await store.claim('job-1', 'worker-c', 60_000))!;
  assert.ok(next.attempt > owner.attempt);
  await assert.rejects(store.checkpoint(owner, 'FREEZE'), /LEASE_LOST/);
  await store.checkpoint(next, 'TOMBSTONE');
});

test('supported PostgreSQL supplies UUID generation in pg_catalog without pgcrypto', async () => {
  const extension = await pool.query("SELECT count(*)::int AS n FROM pg_extension WHERE extname='pgcrypto'");
  assert.equal(extension.rows[0].n, 0);
  const builtin = await pool.query('SELECT pg_catalog.gen_random_uuid()::text AS id');
  assert.match(builtin.rows[0].id, /^[0-9a-f-]{36}$/);
});
