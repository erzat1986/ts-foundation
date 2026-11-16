import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { PgUnitOfWork, PgIdempotencyStore, PgWorkflowStore } from '../../packages/tenant-postgres/src/index.js';

const project = process.env['TS_FOUNDATION_TEST_PROJECT'];
if (!project?.startsWith('tsf-tenant-')) throw new Error('Use npm run test:pg for an isolated test database');
const endpoint = execFileSync('docker', ['compose', '-p', project, '-f', 'compose.test.yaml', 'port', 'postgres', '5432'], { encoding: 'utf8' }).trim();
const pool = new Pool({ host: '127.0.0.1', port: Number(endpoint.split(':').at(-1)), user: 'postgres', database: 'foundation_test', max: 6 });
const uow = new PgUnitOfWork(pool);
const base = { id: 'root', parentId: null, name: 'Root', localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED', version: 1 } as const;
const audit = { eventId: 'e1', aggregateId: 'root', aggregateVersion: 1, actorId: 'subject', action: 'create', requestId: 'request', occurredAt: '2026-01-01T00:00:00Z' };
const outbox = { eventId: 'e1', aggregateId: 'root', aggregateVersion: 1, type: 'tenant.created', payload: { tenantId: 'root' }, occurredAt: audit.occurredAt };
before(async () => { await pool.query(readFileSync('packages/tenant-postgres/migrations/001-control-plane.sql', 'utf8')); });
after(async () => { await pool.end(); });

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
  assert.equal(claimed.filter(x => x.created).length, 1);
  await assert.rejects(store.claim(key, 'hash-two'), /IDEMPOTENCY_CONFLICT/);
  await store.complete(key, 'hash-one', 'result-1');
  assert.equal((await store.claim(key, 'hash-one')).resultRef, 'result-1');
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
