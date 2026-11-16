import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgBusinessPermitService, PgIdentityAdministrationService, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
const identities = new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('session-root','Root','ACTIVE','READY','SHARED',1)");
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('session-root','session-root',0)");

async function issue(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  const identity = await sessions.verify(token);
  const context = await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(token, 'session-root');
  return { token, identity, context };
}

async function setupBusinessAccess(subjectId: string) {
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('session-root',$1,'ACTIVE',1)", [subjectId]);
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,'session-root','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)", [`session-grant-${subjectId}`, subjectId]);
}

test('revoking another session of the same identity preserves the current session and records one event', async () => {
  const current = await issue('session-user');
  const targetToken = await sessions.issueSession(current.identity.subjectId, 60_000);
  const target = await sessions.verify(targetToken);
  await setupBusinessAccess(current.identity.subjectId);

  const result = await identities.revokeSession(current.context, target.sessionRef);

  assert.equal(result.status, 'COMPLETE');
  await assert.rejects(sessions.verify(targetToken), /UNAUTHENTICATED/);
  assert.equal((await sessions.verify(current.token)).sessionRef, current.context.sessionRef);
  assert.equal((await new PgIdentityAdministrationService(fixture.pool).resumeRevokeSession(current.context, result.intentId)).status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='identity.session.revoke'", [`session:${target.sessionRef}`])).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1 AND type='identity.session.revoke'", [`session:${target.sessionRef}`])).rows[0].n, 1);
});

test('session revocation hides sessions of other subjects and refuses the current session without creating intents', async () => {
  const actor = await issue('session-actor');
  const other = await issue('session-other');
  const revokeSession = (sessionRef: string) => identities.revokeSession(actor.context, sessionRef);

  await assert.rejects(() => revokeSession(other.identity.sessionRef), /NOT_FOUND/);
  await assert.rejects(() => revokeSession(actor.context.sessionRef), /INVALID_INPUT/);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='SESSION' AND target_id IN ($1,$2)", [actor.context.sessionRef,other.identity.sessionRef])).rows[0].n, 0);
  assert.equal((await sessions.verify(actor.token)).subjectId, actor.identity.subjectId);
});

test('pending session effects block new permits and can be reconciled before cross-facade completion', async () => {
  const current = await issue('session-effect-user');
  const targetToken = await sessions.issueSession(current.identity.subjectId, 60_000);
  const target = await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(targetToken, 'session-root');
  await setupBusinessAccess(current.identity.subjectId);
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  const permits = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'session-provider', async execute() { executions++; throw new Error('remote outcome unknown'); }, async resolve() { return resolution; } }],
  });
  const effect = await permits.runAuthorizedEffect(target, { targetTenantId: 'session-root', resource: 'reports', action: 'read' }, 'session-provider');
  assert.equal(effect.status, 'UNKNOWN');

  const pending = await identities.revokeSession(current.context, target.sessionRef);
  assert.equal(pending.status, 'PENDING');
  await assert.rejects(permits.runAuthorizedOperation(target, { targetTenantId: 'session-root', resource: 'reports', action: 'read' }, 'READ', async () => 'blocked'), /SECURITY_PENDING/);

  resolution = 'SUCCEEDED';
  assert.equal((await permits.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  const resumed = await new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeSession(current.context, pending.intentId);
  assert.equal(resumed.status, 'COMPLETE');
  assert.equal(executions, 1);
  await assert.rejects(sessions.verify(targetToken), /UNAUTHENTICATED/);
  assert.equal((await sessions.verify(current.token)).subjectId, current.identity.subjectId);
});

test('concurrent duplicate session revocation cannot leave a pending intent', async () => {
  const current = await issue('session-race-user');
  const targetToken = await sessions.issueSession(current.identity.subjectId, 60_000);
  const target = await sessions.verify(targetToken);
  const attempts = await Promise.allSettled([
    identities.revokeSession(current.context, target.sessionRef),
    identities.revokeSession(current.context, target.sessionRef),
  ]);
  for (const attempt of attempts) {
    if (attempt.status === 'fulfilled' && attempt.value.status === 'PENDING') {
      await new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeSession(current.context, attempt.value.intentId);
    }
  }
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled' && attempt.value.status === 'COMPLETE').length, 1);
  await assert.rejects(sessions.verify(targetToken), /UNAUTHENTICATED/);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='SESSION' AND target_id=$1 AND state='PENDING'", [target.sessionRef])).rows[0].n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='identity.session.revoke'", [`session:${target.sessionRef}`])).rows[0].n, 1);
});
