import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgAccessGrantAdministrationService, PgBusinessPermitService, PgSessionIdentityAdapter, PgTenantJobQueryService, createTenantAccessGrantApiHandlers } from '@ts-foundation/tenant-postgres';
import type { PgAccessGrantIssuanceService } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
async function createIdentity(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  return { token, context: await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(token, 'grant-tenant') };
}

const actor = await createIdentity('grant-admin');
const recipient = await createIdentity('grant-recipient');
const unauthorized = await createIdentity('grant-unauthorized');
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('grant-tenant','Grant Tenant','ACTIVE','READY','SHARED',1)");
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('grant-tenant','grant-tenant',0)");
await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('grant-tenant','grant-admin','ACTIVE',1),('grant-tenant','grant-recipient','ACTIVE',1)");
await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('grant-admin-auth','grant-admin','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1),('grant-revoke-limited','grant-unauthorized','SUBTREE','grant-tenant',ARRAY['member:manage'],false,'ACTIVE',1)");
async function addGrant(id: string, actions: string[] = ['read']) {
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,'grant-recipient','grant-tenant','reports',$2,false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'grant-admin')",
    [id, actions],
  );
}
const issuanceStub = { issueGrant: async () => { throw new Error('unused in revoke tests'); } } as unknown as PgAccessGrantIssuanceService;

test('single grant revocation is precise, waits for unresolved effects, and resumes exactly once', async () => {
  await addGrant('grant-revoke-target');
  await addGrant('grant-revoke-alternative');
  const scope = { targetTenantId: 'grant-tenant', resource: 'reports', action: 'read' };
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  const permits = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{
      providerId: 'grant-revocation-provider',
      async execute() { executions++; throw new Error('provider outcome is unknown'); },
      async resolve() { return resolution; },
    }],
  });
  const effect = await permits.runAuthorizedEffect(recipient.context, scope, 'grant-revocation-provider');
  assert.equal(effect.status, 'UNKNOWN');

  const grants = new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  const api = createTenantAccessGrantApiHandlers(issuanceStub, grants);
  const pendingResponse = await api.delete_api_v1_tenants_tenantId_access_grants_recordId_({
    operationId: 'delete_api_v1_tenants_tenantId_access_grants_recordId_', actor: actor.context, requestId: 'grant-delete-pending-request',
    path: { tenantId: 'grant-tenant', recordId: 'grant-revoke-target' }, query: {}, headers: { 'If-Match': '"1"' },
  });
  assert.equal(pendingResponse.status, 202);
  const pending = pendingResponse.body as { readonly id: string; readonly state: string; readonly requestId: string };
  assert.equal(pending.state, 'PENDING');
  assert.equal(pending.requestId, 'grant-delete-pending-request');
  const storedIntent = (await fixture.pool.query('SELECT kind,target_id,expected_version,state,request_id FROM foundation.security_intent WHERE id=$1', [pending.id])).rows[0];
  assert.equal(storedIntent.kind,'GRANT');
  assert.equal(storedIntent.request_id,'grant-delete-pending-request');
  const job = await new PgTenantJobQueryService(fixture.pool).get(actor.context,pending.id);
  assert.equal(job.requestId,'grant-delete-pending-request');
  assert.equal(job.type,'GRANT_REVOKE');

  // 待撤 grant 被屏蔽，但同目标的独立有效 grant仍可单独提供许可。
  assert.equal(await permits.runAuthorizedOperation(recipient.context, scope, 'READ', async () => 'alternative grant'), 'alternative grant');
  await fixture.pool.query("UPDATE foundation.access_grant SET state='REVOKED',version=version+1 WHERE id='grant-revoke-alternative'");
  await assert.rejects(permits.runAuthorizedOperation(recipient.context, scope, 'READ', async () => 'must be denied'), /FORBIDDEN/);

  resolution = 'SUCCEEDED';
  assert.equal((await permits.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  const resumed = await new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeGrant(actor.context, pending.id);
  assert.equal(resumed.status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT state,version FROM foundation.access_grant WHERE id='grant-revoke-target'")).rows[0].state, 'REVOKED');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='grant:grant-revoke-target' AND action='business-grant.revoke'")).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='grant:grant-revoke-target' AND type='business-grant.revoke'")).rows[0].n, 1);
  assert.equal((await new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeGrant(actor.context, pending.id)).status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='grant:grant-revoke-target' AND action='business-grant.revoke'")).rows[0].n, 1);
});

test('DELETE access-grant enforces strong If-Match and path tenant before returning the safe DTO', async () => {
  await addGrant('grant-api-delete');
  const grants = new PgAccessGrantAdministrationService(fixture.pool);
  const handler = createTenantAccessGrantApiHandlers(issuanceStub, grants).delete_api_v1_tenants_tenantId_access_grants_recordId_;
  const invoke = (tenantId: string, ifMatch: string) => handler({
    operationId: 'delete_api_v1_tenants_tenantId_access_grants_recordId_', actor: actor.context, requestId: 'grant-delete-api-request',
    path: { tenantId, recordId: 'grant-api-delete' }, query: {}, headers: { 'If-Match': ifMatch },
  });
  await assert.rejects(invoke('grant-tenant', '"2"'), /VERSION_CONFLICT/);
  await assert.rejects(invoke('other-tenant', '"1"'), /NOT_FOUND/);
  await assert.rejects(invoke('grant-tenant', 'W/"1"'), /INVALID_INPUT/);
  const response = await invoke('grant-tenant', '"1"');
  assert.equal(response.status, 200);
  const dto = response.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(dto).sort(), ['actions','expiresAt','id','includeDescendants','resource','state','subjectId','targetTenantId','version']);
  assert.equal(dto.id, 'grant-api-delete');
  assert.equal(dto.subjectId, 'grant-recipient');
  assert.equal(dto.targetTenantId, 'grant-tenant');
  assert.equal(dto.state, 'REVOKED');
  assert.equal(dto.version, 2);
  assert.equal('secretRef' in dto, false);
});

test('grant revocation requires the exact grant:revoke management action and creates no intent on denial', async () => {
  await addGrant('grant-revoke-denied');
  const grants = new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  await assert.rejects(grants.revokeGrant(unauthorized.context, 'grant-revoke-denied'), /FORBIDDEN/);
  assert.equal((await fixture.pool.query("SELECT state,version FROM foundation.access_grant WHERE id='grant-revoke-denied'")).rows[0].state, 'ACTIVE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='GRANT' AND target_id='grant-revoke-denied'")).rows[0].n, 0);
});

test('concurrent duplicate grant revocations produce one completion and no lingering pending intent', async () => {
  await addGrant('grant-revoke-concurrent');
  const grants = new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  const outcomes = await Promise.allSettled([
    grants.revokeGrant(actor.context, 'grant-revoke-concurrent'),
    grants.revokeGrant(actor.context, 'grant-revoke-concurrent'),
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled' && result.value.status === 'COMPLETE').length, 1);
  assert.equal((await fixture.pool.query("SELECT state,version FROM foundation.access_grant WHERE id='grant-revoke-concurrent'")).rows[0].state, 'REVOKED');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='GRANT' AND target_id='grant-revoke-concurrent' AND state='PENDING'")).rows[0].n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='grant:grant-revoke-concurrent' AND action='business-grant.revoke'")).rows[0].n, 1);
});

test('grant revocation applies the configured timeout while waiting for the tenant tree lock', async () => {
  await addGrant('grant-revoke-lock-timeout');
  const client = await fixture.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(73001,1)');
    await assert.rejects(
      new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 25 }).revokeGrant(actor.context, 'grant-revoke-lock-timeout'),
      (error: unknown) => (error as { code?: string }).code === '55P03',
    );
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.access_grant WHERE id='grant-revoke-lock-timeout'")).rows[0].state, 'ACTIVE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='GRANT' AND target_id='grant-revoke-lock-timeout'")).rows[0].n, 0);
});

test('a manager who loses grant:revoke authority cannot resume a pending grant revocation', async () => {
  const limitedManager = await createIdentity('grant-limited-manager');
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('grant-limited-auth','grant-limited-manager','SUBTREE','grant-tenant',ARRAY['grant:revoke'],false,'ACTIVE',1)");
  await addGrant('grant-revoke-auth-pending');
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const permits = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'grant-auth-provider', async execute() { throw new Error('unknown provider response'); }, async resolve() { return resolution; } }],
  });
  const effect = await permits.runAuthorizedEffect(recipient.context, { targetTenantId: 'grant-tenant', resource: 'reports', action: 'read' }, 'grant-auth-provider');
  const grants = new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  const pending = await grants.revokeGrant(limitedManager.context, 'grant-revoke-auth-pending');
  assert.equal(pending.status, 'PENDING');

  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE id='grant-limited-auth'");
  resolution = 'SUCCEEDED';
  await permits.reconcileEffect(effect.effectId);
  await assert.rejects(new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeGrant(limitedManager.context, pending.intentId), /FORBIDDEN/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0].state, 'BLOCKED_AUTH');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.access_grant WHERE id='grant-revoke-auth-pending'")).rows[0].state, 'ACTIVE');
});

test('a changed grant version turns its pending revocation intent into CONFLICT', async () => {
  await addGrant('grant-revoke-stale');
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const permits = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'grant-stale-provider', async execute() { throw new Error('unknown provider response'); }, async resolve() { return resolution; } }],
  });
  const effect = await permits.runAuthorizedEffect(recipient.context, { targetTenantId: 'grant-tenant', resource: 'reports', action: 'read' }, 'grant-stale-provider');
  const grants = new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  const pending = await grants.revokeGrant(actor.context, 'grant-revoke-stale');
  assert.equal(pending.status, 'PENDING');
  await fixture.pool.query("UPDATE foundation.access_grant SET version=version+1 WHERE id='grant-revoke-stale'");
  resolution = 'SUCCEEDED';
  await permits.reconcileEffect(effect.effectId);

  await assert.rejects(new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 }).resumeRevokeGrant(actor.context, pending.intentId), /VERSION_CONFLICT/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0].state, 'CONFLICT');
  assert.equal((await fixture.pool.query("SELECT state,version FROM foundation.access_grant WHERE id='grant-revoke-stale'")).rows[0].state, 'ACTIVE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='grant:grant-revoke-stale' AND action='business-grant.revoke'")).rows[0].n, 0);
});
