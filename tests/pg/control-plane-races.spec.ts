import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import {
  PgAccessGrantAdministrationService,
  PgBusinessPermitService,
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
