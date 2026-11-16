import { Pool } from 'pg';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { createPgFixture } from './fixture.js';
const fixture = await createPgFixture();
after(() => fixture.close());
const factory = new TenantContextFactory({ async verify() { return { subjectId: 'subject', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z' }; } }, { async assertCanSelect() {} });
const actor = await factory.create('synthetic-test-identity', 'A');
// 此文件只证明屏障原语；真正的grant/身份/路由资格由后续整合测试证明。
const authorize = async () => ({ ancestorIds: ['A'], grantIds: ['grant-1'], treeVersion: 1, routeVersion: null });
const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 25 });

test('pending security intent is committed before timeout and blocks new permits', async () => {
  const lease = await barrier.acquire(actor, { targetTenantId: 'A', resource: 'reports', action: 'read' }, 'READ', authorize);
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'A', expectedVersion: 1 }, async () => {});
  let changed = false;
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => { changed = true; }), 'PENDING');
  assert.equal(changed, false);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [ticket.id])).rows[0].state, 'PENDING');
  await assert.rejects(barrier.acquire(actor, { targetTenantId: 'A', resource: 'reports', action: 'read' }, 'READ', authorize), /SECURITY_PENDING/);
  await lease.complete(); await lease.release();
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => { changed = true; }), 'COMPLETE');
  assert.equal(changed, true);
});

test('unknown effects prevent successful revocation even after the old session lock is released', async () => {
  const lease = await barrier.acquire(actor, { targetTenantId: 'B', resource: 'reports', action: 'write' }, 'EFFECT', async () => ({ ancestorIds: ['B'], grantIds: ['grant-2'], treeVersion: 1, routeVersion: null }));
  await lease.unknown(); await lease.release();
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'B', expectedVersion: 1 }, async () => {});
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => {}), 'PENDING');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [lease.effectId])).rows[0].state, 'UNKNOWN');
});

test('connection loss aborts the permit and never marks its effect successful', async () => {
  const lease = await barrier.acquire(actor, { targetTenantId: 'C', resource: 'reports', action: 'write' }, 'WRITE', async () => ({ ancestorIds: ['C'], grantIds: [], treeVersion: 1, routeVersion: null }));
  const aborted = new Promise<void>(resolve => lease.signal.addEventListener('abort', () => resolve(), { once: true }));
  const pid = (await fixture.pool.query('SELECT backend_pid FROM foundation.security_effect WHERE id=$1', [lease.effectId])).rows[0].backend_pid;
  await fixture.pool.query('SELECT pg_terminate_backend($1)', [pid]);
  await aborted;
  await assert.rejects(lease.complete(), /UNKNOWN_EFFECT/);
  await lease.unknown(); await lease.release();
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [lease.effectId])).rows[0].state, 'UNKNOWN');
});


test('WRITE_FROZEN permits reads only, while ALL_FROZEN also blocks reads', async () => {
  const scope = { targetTenantId: 'D', resource: 'reports', action: 'read' };
  const check = async () => ({ ancestorIds: ['D'], grantIds: [], treeVersion: 1, routeVersion: null });
  await fixture.pool.query("INSERT INTO foundation.security_freeze(tenant_id,mode) VALUES('D','WRITE_FROZEN')");
  const read = await barrier.acquire(actor, scope, 'READ', check); await read.complete(); await read.release();
  for (const kind of ['WRITE','EFFECT'] as const) await assert.rejects(barrier.acquire(actor, scope, kind, check), /TENANT_FROZEN/);
  await fixture.pool.query("UPDATE foundation.security_freeze SET mode='ALL_FROZEN' WHERE tenant_id='D'");
  await assert.rejects(barrier.acquire(actor, scope, 'READ', check), /TENANT_FROZEN/);
});
test('lost mutation authority retains a durable blocked intent', async () => {
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'E', expectedVersion: 1 }, async () => {});
  await assert.rejects(barrier.finish(actor, ticket.id, async () => { throw new Error('FORBIDDEN'); }, async () => { assert.fail('must not mutate'); }), /FORBIDDEN/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [ticket.id])).rows[0].state, 'BLOCKED_AUTH');
  await assert.rejects(barrier.acquire(actor, { targetTenantId: 'E', resource: 'reports', action: 'read' }, 'READ', async () => ({ ancestorIds: ['E'], grantIds: [], treeVersion: 1, routeVersion: null })), /SECURITY_PENDING/);
});
test('cancelled intents cannot execute the cancelled mutation', async () => {
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'F', expectedVersion: 1 }, async () => {});
  await fixture.pool.query("UPDATE foundation.security_intent SET state='CANCELLED' WHERE id=$1", [ticket.id]);
  await assert.rejects(barrier.finish(actor, ticket.id, async () => {}, async () => {}), /VERSION_CONFLICT/);
});
test('failed explicit unlock destroys the connection instead of returning a locked session to the pool', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  pool.on('connect', client => {
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (typeof args[0] === 'string' && args[0].includes('pg_advisory_unlock_shared')) return Promise.reject(new Error('injected-unlock-failure'));
      return Reflect.apply(target,self,args);
    } });
  });
  try {
    const lease = await new PgSecurityBarrier(pool).acquire(actor, { targetTenantId: 'G', resource: 'reports', action: 'read' }, 'READ', async () => ({ ancestorIds: ['G'], grantIds: [], treeVersion: 1, routeVersion: null }));
    await lease.complete();
    await assert.rejects(lease.release(), /injected-unlock-failure/);
    assert.equal(pool.totalCount, 0);
  } finally { await pool.end(); }
});

test('version conflicts retain a distinct durable CONFLICT marker', async () => {
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'H', expectedVersion: 1 }, async () => {});
  const conflict = () => Object.assign(new Error('VERSION_CONFLICT'), { code: 'VERSION_CONFLICT' });
  await assert.rejects(barrier.finish(actor, ticket.id, async () => { throw conflict(); }, async () => {}), /VERSION_CONFLICT/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [ticket.id])).rows[0].state, 'CONFLICT');
});
