import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgBusinessPermitService, PgIdentityAdministrationService, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
async function createIdentity(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  const context = await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(token, 'identity-root');
  return { token, context };
}

const owner = await createIdentity('identity-owner');
const limited = await createIdentity('identity-limited-admin');
const ordinary = await createIdentity('identity-ordinary');
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('identity-root','Root','ACTIVE','READY','SHARED',1)");
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('identity-root','identity-root',0)");
await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('identity-owner-grant','identity-owner','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1),('identity-disable-grant','identity-limited-admin','PLATFORM',NULL,ARRAY['identity:disable'],false,'ACTIVE',1)");
async function grantTarget(subjectId: string) {
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('identity-root',$1,'ACTIVE',1)", [subjectId]);
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,'identity-root','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'identity-owner')", [`identity-business-${subjectId}`, subjectId]);
}

test('only an authorized platform actor can disable a subject and the successful change is audited once', async () => {
  const target = await createIdentity('identity-target');
  await grantTarget(target.context.subjectId);
  const identities = new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  await assert.rejects(identities.disableSubject(ordinary.context, target.context.subjectId), /FORBIDDEN/);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='SUBJECT'")).rows[0].n, 0);

  const changed = await identities.disableSubject(limited.context, target.context.subjectId);
  assert.equal(changed.status, 'COMPLETE');
  assert.equal((await fixture.pool.query('SELECT enabled,session_version FROM foundation.identity_subject WHERE id=$1', [target.context.subjectId])).rows[0].enabled, false);
  await assert.rejects(sessions.verify(target.token), /UNAUTHENTICATED/);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='identity.disable'", [`identity:${target.context.subjectId}`])).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1 AND type='identity.disable'", [`identity:${target.context.subjectId}`])).rows[0].n, 1);
  assert.equal((await new PgIdentityAdministrationService(fixture.pool).resumeDisableSubject(limited.context, changed.intentId)).status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='identity.disable'", [`identity:${target.context.subjectId}`])).rows[0].n, 1);
});

test('subject disable waits for unknown effects and resumes from a new facade after receipt reconciliation', async () => {
  const target = await createIdentity('identity-effect-target');
  await grantTarget(target.context.subjectId);
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  const permits = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'identity-provider', async execute() { executions++; return { receiptReference: 'identity-receipt' }; }, async resolve() { return resolution; } }],
  });
  const effect = await permits.runAuthorizedEffect(target.context, { targetTenantId: 'identity-root', resource: 'reports', action: 'read' }, 'identity-provider');
  assert.equal(effect.status, 'UNKNOWN');
  const identities = new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  const pending = await identities.disableSubject(limited.context, target.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0].state, 'PENDING');
  await assert.rejects(permits.runAuthorizedOperation(target.context, { targetTenantId: 'identity-root', resource: 'reports', action: 'read' }, 'READ', async () => 'blocked'), /SECURITY_PENDING/);

  resolution = 'SUCCEEDED';
  assert.equal((await permits.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  const resumed = await new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeDisableSubject(limited.context, pending.intentId);
  assert.equal(resumed.status, 'COMPLETE');
  assert.equal((await fixture.pool.query('SELECT enabled FROM foundation.identity_subject WHERE id=$1', [target.context.subjectId])).rows[0].enabled, false);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='identity.disable'", [`identity:${target.context.subjectId}`])).rows[0].n, 1);
});

test('losing identity:disable authority before resume leaves the subject enabled and blocks the intent', async () => {
  const target = await createIdentity('identity-auth-target');
  await grantTarget(target.context.subjectId);
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const permits = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'identity-auth-provider', async execute() { return { receiptReference: 'identity-auth-receipt' }; }, async resolve() { return resolution; } }],
  });
  const effect = await permits.runAuthorizedEffect(target.context, { targetTenantId: 'identity-root', resource: 'reports', action: 'read' }, 'identity-auth-provider');
  const pending = await new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).disableSubject(limited.context, target.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE id='identity-disable-grant'");
  resolution = 'SUCCEEDED';
  await permits.reconcileEffect(effect.effectId);
  await assert.rejects(new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeDisableSubject(limited.context, pending.intentId), /FORBIDDEN/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0].state, 'BLOCKED_AUTH');
  assert.equal((await fixture.pool.query('SELECT enabled FROM foundation.identity_subject WHERE id=$1', [target.context.subjectId])).rows[0].enabled, true);
});

test('concurrent owner disables preserve one effective owner and leave no pending subject intents', async () => {
  const otherOwner = await createIdentity('identity-second-owner');
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('identity-second-owner-grant','identity-second-owner','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)");
  const identities = new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 500 });
  const results = await Promise.allSettled([
    identities.disableSubject(owner.context, otherOwner.context.subjectId),
    identities.disableSubject(otherOwner.context, owner.context.subjectId),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await fixture.pool.query("SELECT count(DISTINCT a.subject_id)::int AS n FROM foundation.administrator a JOIN foundation.identity_subject i ON i.id=a.subject_id WHERE a.is_owner AND a.state='ACTIVE' AND i.enabled")).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='SUBJECT' AND state NOT IN ('COMPLETE','CANCELLED') AND target_id IN ('identity-owner','identity-second-owner')")).rows[0].n, 0);
});
