import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgSessionIdentityAdapter, PgMembershipService, PgBusinessPermitService } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
async function createIdentity(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  return { token, context: await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(token, 'member-a') };
}

const admin = await createIdentity('membership-admin');
const target = await createIdentity('membership-target');
const other = await createIdentity('membership-other');
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('member-a','A','ACTIVE','READY','SHARED',1),('member-b','B','ACTIVE','READY','SHARED',1)");
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('member-a','member-a',0),('member-b','member-b',0)");
await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('membership-admin-grant','membership-admin','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)");
await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('member-a','membership-target','ACTIVE',1),('member-b','membership-target','ACTIVE',1),('member-a','membership-other','ACTIVE',1)");
for (const identity of ['membership-target', 'membership-other']) await fixture.pool.query(
  "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,'member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')",
  [`grant-${identity}`, identity],
);
await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-target-b','membership-target','member-b','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
const members = new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 });
const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 100 });

test('membership revocation persists an exact target intent, blocks only that member and resumes from a new service instance', async () => {
  const scope = { targetTenantId: 'member-a', resource: 'reports', action: 'read' };
  let entered!: () => void;
  const operationEntered = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const releaseOperation = new Promise<void>(resolve => { release = resolve; });
  const oldPermit = permits.runAuthorizedOperation(target.context, scope, 'READ', async () => {
    entered();
    await releaseOperation;
  });
  await operationEntered;

  const pending = await members.removeMember(admin.context, 'member-a', target.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  assert.ok(pending.intentId);
  const saved = await fixture.pool.query('SELECT kind,target_id,subject_id,expected_version,state FROM foundation.security_intent WHERE id=$1', [pending.intentId]);
  assert.deepEqual(saved.rows[0], { kind: 'MEMBERSHIP', target_id: 'member-a', subject_id: 'membership-target', expected_version: 1, state: 'PENDING' });

  await assert.rejects(permits.runAuthorizedOperation(target.context, scope, 'READ', async () => 'must be blocked'), /SECURITY_PENDING/);
  await assert.rejects(members.addMember(admin.context, 'member-a', target.context.subjectId), /SECURITY_PENDING/);
  assert.equal(await permits.runAuthorizedOperation(other.context, scope, 'READ', async () => 'other-member'), 'other-member');
  const otherTenantScope = { targetTenantId: 'member-b', resource: 'reports', action: 'read' };
  assert.equal(await permits.runAuthorizedOperation(target.context, otherTenantScope, 'READ', async () => 'other-tenant'), 'other-tenant');

  release();
  await oldPermit;
  const resumed = await new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(admin.context, pending.intentId);
  assert.equal(resumed.status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT state,version FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-target'")).rows[0].state, 'REVOKED');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='membership:member-a:membership-target' AND action='member.remove'")).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='membership:member-a:membership-target' AND type='member.remove'")).rows[0].n, 1);
  assert.equal((await new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(admin.context, pending.intentId)).status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='membership:member-a:membership-target' AND action='member.remove'")).rows[0].n, 1);
});

test('membership revocation stays pending for an unresolved external effect and completes only after receipt reconciliation', async () => {
  const subject = await createIdentity('membership-effect-target');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-effect-target','ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-effect-target','membership-effect-target','member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  const provider = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{
      providerId: 'membership-effect-provider',
      async execute() { executions++; return { receiptReference: 'receipt-membership-effect' }; },
      async resolve() { return resolution; },
    }],
  });
  const effect = await provider.runAuthorizedEffect(subject.context, { targetTenantId: 'member-a', resource: 'reports', action: 'read' }, 'membership-effect-provider');
  assert.equal(effect.status, 'UNKNOWN');
  const pending = await members.removeMember(admin.context, 'member-a', subject.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.security_intent WHERE id=$1", [pending.intentId])).rows[0].state, 'PENDING');

  resolution = 'SUCCEEDED';
  assert.equal((await provider.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  const resumed = await new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(admin.context, pending.intentId);
  assert.equal(resumed.status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-effect-target'")).rows[0].state, 'REVOKED');
});

test('membership revocation records CONFLICT if the membership version changes while its intent is pending', async () => {
  const subject = await createIdentity('membership-stale-target');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-stale-target','ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-stale-target','membership-stale-target','member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const provider = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'stale-provider', async execute() { return { receiptReference: 'stale-receipt' }; }, async resolve() { return resolution; } }],
  });
  const effect = await provider.runAuthorizedEffect(subject.context, { targetTenantId: 'member-a', resource: 'reports', action: 'read' }, 'stale-provider');
  const pending = await members.removeMember(admin.context, 'member-a', subject.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  await fixture.pool.query("UPDATE foundation.membership SET version=2 WHERE tenant_id='member-a' AND subject_id='membership-stale-target'");
  resolution = 'SUCCEEDED';
  await provider.reconcileEffect(effect.effectId);
  await assert.rejects(new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(admin.context, pending.intentId), /VERSION_CONFLICT/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0].state, 'CONFLICT');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-stale-target'")).rows[0].state, 'ACTIVE');
});

test('membership revocation records BLOCKED_AUTH if the manager loses authority before resume', async () => {
  const manager = await createIdentity('membership-limited-manager');
  const subject = await createIdentity('membership-auth-target');
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('membership-limited-grant','membership-limited-manager','SUBTREE','member-a',ARRAY['member:manage'],false,'ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-auth-target','ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-auth-target','membership-auth-target','member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const provider = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'auth-provider', async execute() { return { receiptReference: 'auth-receipt' }; }, async resolve() { return resolution; } }],
  });
  const effect = await provider.runAuthorizedEffect(subject.context, { targetTenantId: 'member-a', resource: 'reports', action: 'read' }, 'auth-provider');
  const pending = await new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).removeMember(manager.context, 'member-a', subject.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE id='membership-limited-grant'");
  resolution = 'SUCCEEDED';
  await provider.reconcileEffect(effect.effectId);
  await assert.rejects(new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(manager.context, pending.intentId), /FORBIDDEN/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0].state, 'BLOCKED_AUTH');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-auth-target'")).rows[0].state, 'ACTIVE');
});
