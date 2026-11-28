import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { Pool, type PoolClient } from 'pg';
import {
  PgAccessGrantAdministrationService,
  PgBusinessPermitService,
  PgIdentityAdministrationService,
  PgMembershipService,
  PgSessionIdentityAdapter,
} from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

const sessions = new PgSessionIdentityAdapter(fixture.pool);
const contexts = new TenantContextFactory(sessions, { async assertCanSelect() {} });

async function issueActor(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  return contexts.create(token, 'race-tenant');
}

await fixture.pool.query(
  "INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('race-tenant','Race Tenant','ACTIVE','READY','SHARED',1)",
);
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('race-tenant','race-tenant',0)");

test('T14 revocation fences new writes and sends while allowing an in-flight write and reconciling a sent effect', async () => {
  const suffix = randomUUID();
  const adminSubject = `t14-admin-${suffix}`;
  const targetSubject = `t14-target-${suffix}`;
  const admin = await issueActor(adminSubject);
  const target = await issueActor(targetSubject);
  await fixture.pool.query(
    'INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,\'PLATFORM\',NULL,ARRAY[\'*\'],true,\'ACTIVE\',1)',
    [`t14-admin-grant-${suffix}`, adminSubject],
  );
  await fixture.pool.query(
    'INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES(\'race-tenant\',$1,\'ACTIVE\',1)', [targetSubject],
  );
  await fixture.pool.query(
    `INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by)
      VALUES($1,$2,'race-tenant','reports',ARRAY['write','send'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$3)`,
    [`t14-grant-${suffix}`, targetSubject, adminSubject],
  );
  await fixture.pool.query(`CREATE TABLE IF NOT EXISTS public.t14_write_probe (id text PRIMARY KEY, subject_id text NOT NULL)`);

  let releaseWrite!: () => void;
  let releaseSend!: () => void;
  let markWriteStarted!: () => void;
  let markSendStarted!: () => void;
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
  const writeStarted = new Promise<void>(resolve => { markWriteStarted = resolve; });
  const sendStarted = new Promise<void>(resolve => { markSendStarted = resolve; });
  let sendExecutions = 0;
  let resolveCalls = 0;
  let resolution: 'SUCCEEDED' | 'UNKNOWN' = 'UNKNOWN';
  const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 100, effectAdapters: [{
    providerId: `t14-provider-${suffix}`,
    async execute({ effectId }) {
      sendExecutions++;
      markSendStarted();
      await sendGate;
      return { receiptReference: `receipt:${effectId}` };
    },
    async resolve() { resolveCalls++; return resolution; },
  }] });
  const writeScope = { targetTenantId: 'race-tenant', resource: 'reports', action: 'write' };
  const sendScope = { targetTenantId: 'race-tenant', resource: 'reports', action: 'send' };
  const write = permits.runAuthorizedOperation(target, writeScope, 'WRITE', async () => {
    markWriteStarted();
    await writeGate;
    await fixture.pool.query('INSERT INTO public.t14_write_probe(id,subject_id) VALUES($1,$2)', [`t14-write-${suffix}`, targetSubject]);
    return 'committed';
  });
  const send = permits.runAuthorizedEffect(target, sendScope, `t14-provider-${suffix}`);
  await Promise.all([writeStarted, sendStarted]);

  const membership = new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 });
  const revoke = await membership.removeMember(admin, 'race-tenant', targetSubject);
  assert.equal(revoke.status, 'PENDING', 'revocation cannot report completion while earlier permits are held');
  assert.ok(revoke.intentId);
  await assert.rejects(permits.runAuthorizedOperation(target, writeScope, 'WRITE', async () => {
    throw new Error('write started after revocation intent');
  }), /FORBIDDEN|SECURITY_PENDING/);
  await assert.rejects(permits.runAuthorizedEffect(target, sendScope, `t14-provider-${suffix}`), /FORBIDDEN|SECURITY_PENDING/);
  assert.equal(sendExecutions, 1, 'a send after the intent must be rejected before provider execution');

  releaseWrite();
  assert.equal(await write, 'committed');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM public.t14_write_probe WHERE id=$1', [`t14-write-${suffix}`])).rows[0]!.n, 1,
    'a write that acquired its permit before the revocation intent may finish');
  releaseSend();
  const unknown = await send;
  assert.equal(unknown.status, 'UNKNOWN', 'a sent request without a confirmed receipt remains unresolved');
  assert.equal(sendExecutions, 1);
  assert.equal(resolveCalls, 1);
  assert.equal((await membership.resumeRemoveMember(admin, revoke.intentId)).status, 'PENDING');

  resolution = 'SUCCEEDED';
  assert.equal((await permits.reconcileEffect(unknown.effectId)).status, 'SUCCEEDED');
  assert.equal(sendExecutions, 1, 'reconciliation must query the same request, never resend it');
  assert.equal((await membership.resumeRemoveMember(admin, revoke.intentId)).status, 'COMPLETE');
  await assert.rejects(permits.runAuthorizedEffect(target, sendScope, `t14-provider-${suffix}`), /FORBIDDEN/);
  assert.equal(sendExecutions, 1, 'no new send is accepted after revocation completes');
});

test('membership and exact grant revocations share an unknown effect barrier and resume independently', async () => {
  const actor = await issueActor('race-platform-admin');
  const target = await issueActor('race-target');
  await fixture.pool.query(
    "INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('race-admin-grant','race-platform-admin','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)",
  );
  await fixture.pool.query(
    "INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('race-tenant','race-target','ACTIVE',1)",
  );
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES ('race-target-grant','race-target','race-tenant','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'race-platform-admin')",
  );

  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  const permits = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{
      providerId: 'race-provider',
      async execute() {
        executions++;
        return { receiptReference: 'race-provider-receipt' };
      },
      async resolve() { return resolution; },
    }],
  });
  const scope = { targetTenantId: 'race-tenant', resource: 'reports', action: 'read' };
  const effect = await permits.runAuthorizedEffect(target, scope, 'race-provider');
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal(executions, 1);

  const [membershipPending, grantPending] = await Promise.all([
    new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).removeMember(actor, 'race-tenant', 'race-target'),
    new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).revokeGrant(actor, 'race-target-grant'),
  ]);
  assert.equal(membershipPending.status, 'PENDING');
  assert.equal(grantPending.status, 'PENDING');
  assert.ok(membershipPending.intentId);
  assert.ok(grantPending.intentId);

  const intents = await fixture.pool.query(
    "SELECT kind,target_id,subject_id,state FROM foundation.security_intent WHERE id=ANY($1::uuid[]) ORDER BY kind",
    [[membershipPending.intentId, grantPending.intentId]],
  );
  assert.deepEqual(intents.rows, [
    { kind: 'GRANT', target_id: 'race-target-grant', subject_id: null, state: 'PENDING' },
    { kind: 'MEMBERSHIP', target_id: 'race-tenant', subject_id: 'race-target', state: 'PENDING' },
  ]);
  await assert.rejects(
    permits.runAuthorizedOperation(target, scope, 'READ', async () => 'must not run'),
    /FORBIDDEN/,
  );
  assert.equal(executions, 1);
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='race-tenant' AND subject_id='race-target'")).rows[0].state, 'ACTIVE');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.access_grant WHERE id='race-target-grant'")).rows[0].state, 'ACTIVE');

  resolution = 'SUCCEEDED';
  assert.equal((await permits.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  const [membershipDone, grantDone] = await Promise.all([
    new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(actor, membershipPending.intentId),
    new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeGrant(actor, grantPending.intentId),
  ]);
  assert.equal(membershipDone.status, 'COMPLETE');
  assert.equal(grantDone.status, 'COMPLETE');
  const versionsBeforeRepeat = await fixture.pool.query(
    "SELECT 'membership' AS kind,version FROM foundation.membership WHERE tenant_id='race-tenant' AND subject_id='race-target' UNION ALL SELECT 'grant' AS kind,version FROM foundation.access_grant WHERE id='race-target-grant' ORDER BY kind",
  );
  assert.equal((await new PgMembershipService(fixture.pool).resumeRemoveMember(actor, membershipPending.intentId)).status, 'COMPLETE');
  assert.equal((await new PgAccessGrantAdministrationService(fixture.pool).resumeRevokeGrant(actor, grantPending.intentId)).status, 'COMPLETE');
  assert.deepEqual(
    (await fixture.pool.query(
      "SELECT 'membership' AS kind,version FROM foundation.membership WHERE tenant_id='race-tenant' AND subject_id='race-target' UNION ALL SELECT 'grant' AS kind,version FROM foundation.access_grant WHERE id='race-target-grant' ORDER BY kind",
    )).rows,
    versionsBeforeRepeat.rows,
  );

  assert.deepEqual(
    (await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='race-tenant' AND subject_id='race-target'")).rows[0],
    { state: 'REVOKED' },
  );
  assert.deepEqual(
    (await fixture.pool.query("SELECT state FROM foundation.access_grant WHERE id='race-target-grant'")).rows[0],
    { state: 'REVOKED' },
  );
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE id=ANY($1::uuid[]) AND state='COMPLETE'", [[membershipPending.intentId, grantPending.intentId]])).rows[0].n, 2);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='membership:race-tenant:race-target' AND action='member.remove'")).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='grant:race-target-grant' AND action='business-grant.revoke'")).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='membership:race-tenant:race-target' AND type='member.remove'")).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='grant:race-target-grant' AND type='business-grant.revoke'")).rows[0].n, 1);
});

test('session, membership, and exact grant revocations coordinate after control-connection loss', async t => {
  await sessions.registerSubject('race-three-admin');
  const actorToken = await sessions.issueSession('race-three-admin', 60_000);
  const actor = await contexts.create(actorToken, 'race-tenant');
  await fixture.pool.query(
    "INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('race-three-admin-grant','race-three-admin','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)",
  );
  await fixture.pool.query(
    "INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('race-tenant','race-three-admin','ACTIVE',1)",
  );
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES ('race-three-target-grant','race-three-admin','race-tenant','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'race-three-admin')",
  );

  const effectToken = await sessions.issueSession('race-three-admin', 60_000);
  const effectActor = await contexts.create(effectToken, 'race-tenant');
  assert.notEqual(effectActor.sessionRef, actor.sessionRef);
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  const controlPool = new Pool({ ...fixture.pool.options, max: 1 });
  t.after(() => controlPool.end());
  let controlClient: PoolClient | undefined;
  controlPool.on('connect', client => { controlClient = client; });
  const permits = new PgBusinessPermitService(controlPool, {
    lockTimeoutMs: 100,
    effectAdapters: [{
      providerId: 'race-three-provider',
      async execute({ signal }) {
        executions++;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('provider observed permit control connection loss')), { once: true });
          setImmediate(() => controlClient!.emit('error', new Error('controlled permit control connection loss')));
        });
      },
      async resolve() { return resolution; },
    }],
  });
  const scope = { targetTenantId: 'race-tenant', resource: 'reports', action: 'read' };
  const effect = await permits.runAuthorizedEffect(effectActor, scope, 'race-three-provider');
  assert.equal(effect.status, 'UNKNOWN');

  const [membershipPending, grantPending, sessionPending] = await Promise.all([
    new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).removeMember(actor, 'race-tenant', 'race-three-admin'),
    new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).revokeGrant(actor, 'race-three-target-grant'),
    new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).revokeSession(actor, effectActor.sessionRef),
  ]);
  assert.equal(membershipPending.status, 'PENDING');
  assert.equal(grantPending.status, 'PENDING');
  assert.equal(sessionPending.status, 'PENDING');
  assert.ok(membershipPending.intentId);
  assert.ok(grantPending.intentId);
  assert.ok(sessionPending.intentId);

  const intentIds = [membershipPending.intentId, grantPending.intentId, sessionPending.intentId];
  const intents = await fixture.pool.query(
    'SELECT kind,target_id,subject_id,state FROM foundation.security_intent WHERE id=ANY($1::uuid[]) ORDER BY kind',
    [intentIds],
  );
  assert.deepEqual(intents.rows, [
    { kind: 'GRANT', target_id: 'race-three-target-grant', subject_id: null, state: 'PENDING' },
    { kind: 'MEMBERSHIP', target_id: 'race-tenant', subject_id: 'race-three-admin', state: 'PENDING' },
    { kind: 'SESSION', target_id: effectActor.sessionRef, subject_id: null, state: 'PENDING' },
  ]);
  await assert.rejects(
    permits.runAuthorizedOperation(effectActor, scope, 'READ', async () => 'must not run'),
    /FORBIDDEN/,
  );
  assert.equal(executions, 1);
  assert.equal((await sessions.verify(actorToken)).sessionRef, actor.sessionRef);
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='race-tenant' AND subject_id='race-three-admin'")).rows[0].state, 'ACTIVE');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.access_grant WHERE id='race-three-target-grant'")).rows[0].state, 'ACTIVE');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.identity_session WHERE id=$1', [effectActor.sessionRef])).rows[0].n, 1);

  resolution = 'SUCCEEDED';
  assert.equal((await permits.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  const [membershipDone, grantDone, sessionDone] = await Promise.all([
    new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(actor, membershipPending.intentId),
    new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeGrant(actor, grantPending.intentId),
    new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeSession(actor, sessionPending.intentId),
  ]);
  assert.equal(membershipDone.status, 'COMPLETE');
  assert.equal(grantDone.status, 'COMPLETE');
  assert.equal(sessionDone.status, 'COMPLETE');
  assert.equal((await new PgMembershipService(fixture.pool).resumeRemoveMember(actor, membershipPending.intentId)).status, 'COMPLETE');
  assert.equal((await new PgAccessGrantAdministrationService(fixture.pool).resumeRevokeGrant(actor, grantPending.intentId)).status, 'COMPLETE');
  assert.equal((await new PgIdentityAdministrationService(fixture.pool).resumeRevokeSession(actor, sessionPending.intentId)).status, 'COMPLETE');

  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='race-tenant' AND subject_id='race-three-admin'")).rows[0].state, 'REVOKED');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.access_grant WHERE id='race-three-target-grant'")).rows[0].state, 'REVOKED');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.identity_session WHERE id=$1', [effectActor.sessionRef])).rows[0].n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE id=ANY($1::uuid[]) AND state='COMPLETE'", [intentIds])).rows[0].n, 3);
  await assert.rejects(sessions.verify(effectToken), /UNAUTHENTICATED/);
  await assert.rejects(
    permits.runAuthorizedEffect(effectActor, scope, 'race-three-provider'),
    /UNAUTHENTICATED/,
  );
  assert.equal((await sessions.verify(actorToken)).sessionRef, actor.sessionRef);
  assert.equal(executions, 1);

  const recorded = await fixture.pool.query(
    "SELECT aggregate_id,action FROM foundation.audit WHERE aggregate_id IN ('membership:race-tenant:race-three-admin','grant:race-three-target-grant',$1) ORDER BY aggregate_id",
    [`session:${effectActor.sessionRef}`],
  );
  assert.deepEqual(recorded.rows, [
    { aggregate_id: `grant:race-three-target-grant`, action: 'business-grant.revoke' },
    { aggregate_id: 'membership:race-tenant:race-three-admin', action: 'member.remove' },
    { aggregate_id: `session:${effectActor.sessionRef}`, action: 'identity.session.revoke' },
  ]);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='membership:race-tenant:race-three-admin' AND type='member.remove'")).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='grant:race-three-target-grant' AND type='business-grant.revoke'")).rows[0].n, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1 AND type=\'identity.session.revoke\'', [`session:${effectActor.sessionRef}`])).rows[0].n, 1);
  assert.equal(executions, 1);
});
