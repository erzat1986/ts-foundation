import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { TenantError } from '@ts-foundation/tenant-core';
import { getPermitAcquireFailure, PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { createPgFixture } from './fixture.js';
const fixture = await createPgFixture();
after(() => fixture.close());
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) SELECT id,id,'ACTIVE','READY','SHARED',1 FROM unnest(ARRAY['A','B','C','D','E','F','G','H','I','J','K','L']) id");
const factory = new TenantContextFactory({ async verify() { return { subjectId: 'subject', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z' }; } }, { async assertCanSelect() {} });
const actor = await factory.create('synthetic-test-identity', 'A');
// 此文件只证明屏障原语；真正的grant/身份/路由资格由后续整合测试证明。
const authorize = async () => ({ ancestorIds: ['A'], grantIds: ['grant-1'], treeVersion: 1, routeVersion: null });
const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 25 });

test('permit acquire error reports effect registration uncertainty after commit response loss', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  pool.on('connect', client => {
    let loseCommitResponse = true;
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (args[0] === 'COMMIT' && loseCommitResponse) {
        loseCommitResponse = false;
        return Reflect.apply(target, self, args).then(() => { throw new Error('commit-response-lost'); });
      }
      return Reflect.apply(target, self, args);
    } });
  });
  try {
    let caught: unknown;
    await assert.rejects(new PgSecurityBarrier(pool).acquire(actor,
      { targetTenantId: 'A', resource: 'reports', action: 'read' }, 'READ', authorize), error => {
        caught = error;
        return error instanceof Error && error.message === 'commit-response-lost';
      });
    const info = getPermitAcquireFailure(caught);
    assert.ok(info?.effectId);
    assert.equal(info?.registrationAttempted, true);
    assert.equal((await pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [info!.effectId])).rows[0]!.state, 'STARTED');
    await fixture.pool.query('DELETE FROM foundation.security_effect WHERE id=$1', [info!.effectId]);
  } finally { await pool.end(); }
});

test('a move intent without a validated command snapshot is rejected before persistence', async () => {
  const count = async () => (await fixture.pool.query(
    "SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='A'",
  )).rows[0]?.n;
  const before = await count();
  let callbackCalled = false;
  await assert.rejects(barrier.prepare(actor, { kind: 'TENANT', targetId: 'A', expectedVersion: 1 },
    async () => {}, async () => { callbackCalled = true; }), { code: 'INVALID_INPUT' });
  assert.equal(callbackCalled, false);
  assert.equal(await count(), before);
});

test('membership subject IDs over the persistent limit are rejected before authorization', async () => {
  let authorizeCalled = false;
  await assert.rejects(barrier.prepare(actor, {
    kind: 'MEMBERSHIP', targetId: 'A', subjectId: 's'.repeat(129), expectedVersion: 1,
  }, async () => { authorizeCalled = true; }), { code: 'INVALID_INPUT' });
  assert.equal(authorizeCalled, false);
});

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
  const lease = await barrier.acquire(actor, { targetTenantId: 'B', resource: 'reports', action: 'write' }, 'EFFECT', async () => ({ ancestorIds: ['B'], grantIds: ['grant-2'], treeVersion: 1, routeVersion: null }), 'test-provider');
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
  for (const kind of ['WRITE','EFFECT'] as const) await assert.rejects(barrier.acquire(actor, scope, kind, check, kind === 'EFFECT' ? 'test-provider' : undefined), /TENANT_FROZEN/);
  await fixture.pool.query("UPDATE foundation.security_freeze SET mode='ALL_FROZEN' WHERE tenant_id='D'");
  await assert.rejects(barrier.acquire(actor, scope, 'READ', check), /TENANT_FROZEN/);
});

test('security freezes require an existing tenant even when no migration owns the freeze', async () => {
  await assert.rejects(fixture.pool.query(
    "INSERT INTO foundation.security_freeze(tenant_id,mode) VALUES('missing-freeze-tenant','WRITE_FROZEN')"),
  (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23503');
});
test('lost mutation authority retains a durable blocked intent', async () => {
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'E', expectedVersion: 1 }, async () => {});
  await assert.rejects(barrier.finish(actor, ticket.id, async () => { throw new TenantError('FORBIDDEN'); }, async () => { assert.fail('must not mutate'); }), /FORBIDDEN/);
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


test('partial lock acquisition failure never returns a session lock to the pool', async () => {
  for (const operation of ['acquire','prepare'] as const) {
    const pool = new Pool({ ...fixture.pool.options, max: 1 });
    pool.on('connect', client => {
      client.query = new Proxy(client.query, { apply(target,self,args) {
        if (typeof args[0] === 'string' && args[0].includes("set_config('lock_timeout','0'")) return Promise.reject(new Error('injected-lock-reset'));
        return Reflect.apply(target,self,args);
      } });
    });
    try {
      const guarded = new PgSecurityBarrier(pool);
      if (operation === 'acquire') await assert.rejects(guarded.acquire(actor, { targetTenantId: 'I', resource: 'reports', action: 'read' }, 'READ', async () => ({ ancestorIds: ['I'],grantIds: [],treeVersion: 1,routeVersion: null })), /injected-lock-reset/);
      else await assert.rejects(guarded.prepare(actor, { kind: 'TENANT',targetId: 'I',expectedVersion: 1 }, async () => {}), /injected-lock-reset/);
      assert.equal(pool.totalCount,0);
    } finally { await pool.end(); }
  }
});
test('permit registration and intent preparation have one database serialization point', async () => {
  const orderedBarrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 2000 });
  let entered!: () => void; let continueCheck!: () => void; let prepared!: () => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  const proceed = new Promise<void>(resolve => { continueCheck = resolve; });
  const prepareEntered = new Promise<'entered'>(resolve => { prepared = () => resolve('entered'); });
  const acquiring = orderedBarrier.acquire(actor, { targetTenantId: 'I',resource: 'reports',action: 'read' }, 'READ', async () => { entered(); await proceed; return { ancestorIds: ['I'],grantIds: [],treeVersion: 1,routeVersion: null }; });
  await checking;
  const preparing = orderedBarrier.prepare(actor, { kind: 'TENANT',targetId: 'I',expectedVersion: 1 }, async () => { prepared(); });
  let stop = false;
  const waiting = (async () => {
    const deadline = Date.now()+1500;
    while (!stop && Date.now()<deadline) {
      const row = await fixture.pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=73003 AND objid=1 AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) LIMIT 1");
      if (row.rowCount) return 'waiting';
    }
    return 'not-waiting';
  })();
  try {
    const first = await Promise.race([prepareEntered,waiting]);
    stop = true; await waiting;
    assert.equal(first,'waiting');
  } finally {
    stop = true; continueCheck();
    const lease = await acquiring; await preparing;
    await lease.complete(); await lease.release();
  }
});
test('unknown intent cannot report PENDING without an existing durable marker', async () => {
  const lease = await barrier.acquire(actor, { targetTenantId: 'J',resource: 'reports',action: 'read' }, 'READ', async () => ({ ancestorIds: ['J'],grantIds: [],treeVersion: 1,routeVersion: null }));
  try { await assert.rejects(barrier.finish(actor,randomUUID(),async () => {},async () => {}), /NOT_FOUND/); }
  finally { await lease.complete(); await lease.release(); }
});
test('stale expected version is centrally rejected even if authorization allows the actor', async () => {
  const ticket = await barrier.prepare(actor, { kind: 'TENANT',targetId: 'K',expectedVersion: 1 }, async () => {});
  await fixture.pool.query("UPDATE foundation.tenant SET version=2 WHERE id='K'");
  let changed = false;
  await assert.rejects(barrier.finish(actor,ticket.id,async () => {},async () => { changed=true; }), /VERSION_CONFLICT/);
  assert.equal(changed,false);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1',[ticket.id])).rows[0].state,'CONFLICT');
});

test('completed intent replay returns terminal status without reauthorizing or mutating', async () => {
  const ticket = await barrier.prepare(actor, { kind: 'TENANT',targetId: 'A',expectedVersion: 1 }, async () => {});
  await barrier.finish(actor,ticket.id,async () => {},async () => {});
  let authorizeCalled = false;
  let mutateCalled = false;
  const status = await barrier.finish(actor,ticket.id,async () => { authorizeCalled = true; throw new Error('FORBIDDEN'); },async () => { mutateCalled = true; });
  assert.equal(status, 'COMPLETE');
  assert.equal(authorizeCalled, false);
  assert.equal(mutateCalled, false);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1',[ticket.id])).rows[0].state,'COMPLETE');
});
test('transaction-bound query callbacks cannot escape their authorization or mutation phase', async () => {
  let leaked: ((sql: string) => Promise<unknown>) | undefined;
  const ticket = await barrier.prepare(actor, { kind: 'TENANT',targetId: 'A',expectedVersion: 1 }, async query => { leaked=query; });
  await assert.rejects(() => leaked!('SELECT 1'), /TRANSACTION_CLOSED/);
  await barrier.finish(actor,ticket.id,async () => {},async query => { leaked=query; });
  await assert.rejects(() => leaked!('SELECT 1'), /TRANSACTION_CLOSED/);
});


test('database rejects null, empty, whitespace and duplicated grant actions', async () => {
  await fixture.pool.query("INSERT INTO foundation.identity_subject(id) VALUES('issuer'),('recipient')");
  for (const actions of [[null],[''],[' '],['read','read'],['read',null]]) {
    await assert.rejects(fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,'recipient','A','reports',$2,false,clock_timestamp(),clock_timestamp()+interval '1 hour','ACTIVE',1,'issuer')",[randomUUID(),actions]), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  }
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('valid-grant','recipient','A','reports',ARRAY['read','write'],false,clock_timestamp(),clock_timestamp()+interval '1 hour','ACTIVE',1,'issuer')");
});
test('deleted target records a conflict instead of remaining pending forever', async () => {
  const ticket = await barrier.prepare(actor,{ kind: 'TENANT',targetId: 'L',expectedVersion: 1 },async () => {});
  await fixture.pool.query("DELETE FROM foundation.tenant WHERE id='L'");
  await assert.rejects(barrier.finish(actor,ticket.id,async () => {},async () => {}), /NOT_FOUND/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1',[ticket.id])).rows[0].state,'CONFLICT');
});
test('malformed UUID shape returns the domain not-found error before SQL lookup', async () => {
  await assert.rejects(barrier.finish(actor,'------------------------------------',async () => {},async () => {}), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'NOT_FOUND');
});
