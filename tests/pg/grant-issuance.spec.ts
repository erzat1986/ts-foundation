import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantError, type GrantAuthority, type GrantAuthorityPolicy, type IssueBusinessGrantCommand } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createTenantAccessGrantApiHandlers, PgAccessGrantAdministrationService, PgAccessGrantIssuanceService, PgBusinessPermitService, PgSessionIdentityAdapter, PgTenantJobQueryService } from '@ts-foundation/tenant-postgres';
import { PgManagementPolicy } from '../../packages/tenant-postgres/src/management-policy.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
async function createIdentity(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  return { context: await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(token, 'issue-root') };
}
const issuer = await createIdentity('issue-issuer');
const recipient = await createIdentity('issue-recipient');
test('management policy revalidates the local session under a row lock after host identity callback', async () => {
  const statements: string[] = [];
  let callbackRan = false;
  const query = async (sql: string) => { statements.push(sql); return { rows: [{}], rowCount: 1 }; };
  const policy = new PgManagementPolicy(query as never, async () => { callbackRan = true; });
  await policy.checkManagement(issuer.context, 'issue-root', 'tenant:manage');
  assert.equal(callbackRan, true);
  assert.match(statements[0]!, /identity_session[\s\S]*FOR SHARE OF s,i/);
  assert.match(statements[1]!, /administrator/);
});
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('issue-root','Issue Root','ACTIVE','READY','SHARED',1),('issue-child','Issue Child','ACTIVE','READY','SHARED',1),('issue-other','Issue Other','ACTIVE','READY','SHARED',1)");
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('issue-root','issue-root',0),('issue-root','issue-child',1),('issue-child','issue-child',0),('issue-other','issue-other',0)");
await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('issue-root','issue-issuer','ACTIVE',1),('issue-root','issue-recipient','ACTIVE',1),('issue-child','issue-issuer','ACTIVE',1),('issue-child','issue-recipient','ACTIVE',1)");
await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('issue-owner','issue-issuer','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)");

const maxExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
const authority: GrantAuthority = {
  allowedTargets: ['issue-root'], resourceActions: { reports: ['read'] }, includeDescendants: false,
  maxExpiresAt, allowSelfGrant: false,
};
const policyFor = (resolve: (request: { targetTenantId: string; resource: string; actions: readonly string[] }) => GrantAuthority): GrantAuthorityPolicy => ({
  async grantAuthority(_actor, request) { return resolve(request); },
});
test('grant PostgreSQL facades reject invalid pools, options and policy hooks at construction', () => {
  assert.throws(() => new PgAccessGrantAdministrationService(null as never), /INVALID_INPUT/);
  assert.throws(() => new PgAccessGrantAdministrationService(fixture.pool, null as never), /INVALID_INPUT/);
  assert.throws(() => new PgAccessGrantIssuanceService(null as never, { grantAuthorityPolicy: policyFor(() => authority) }), /INVALID_INPUT/);
  assert.throws(() => new PgAccessGrantIssuanceService(fixture.pool, null as never), /INVALID_INPUT/);
  assert.throws(() => new PgAccessGrantIssuanceService(fixture.pool, { grantAuthorityPolicy: null as never }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});
const service = (policy: GrantAuthorityPolicy): PgAccessGrantIssuanceService => new PgAccessGrantIssuanceService(fixture.pool, { grantAuthorityPolicy: policy, lockTimeoutMs: 100 });
const command = (overrides: Partial<IssueBusinessGrantCommand> = {}): IssueBusinessGrantCommand => ({ subjectId: 'issue-recipient', targetTenantId: 'issue-root', resource: 'reports', actions: ['read'], ...overrides });

test('grant issuance uses host authority, safe time defaults, and atomically audits a usable grant', async () => {
  const before = Date.now();
  const created = await service(policyFor(() => authority)).issueGrant(issuer.context, command());
  assert.equal(created.state, 'ACTIVE');
  assert.equal(created.version, 1);
  assert.equal(created.expiresAt, maxExpiresAt);
  assert.ok(Date.parse(created.validFrom) >= before && Date.parse(created.validFrom) <= Date.now());
  const persisted = await fixture.pool.query('SELECT issued_by,state,version FROM foundation.access_grant WHERE id=$1', [created.id]);
  assert.deepEqual(persisted.rows[0], { issued_by: 'issue-issuer', state: 'ACTIVE', version: 1 });
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='business-grant.issue'", [`grant:${created.id}`])).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1 AND type='business-grant.issue'", [`grant:${created.id}`])).rows[0].n, 1);
  const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 100 });
  assert.equal(await permits.runAuthorizedOperation(recipient.context, { targetTenantId: 'issue-root', resource: 'reports', action: 'read' }, 'READ', async () => 'authorized'), 'authorized');
  await assert.rejects(permits.runAuthorizedOperation(recipient.context, { targetTenantId: 'issue-root', resource: 'reports', action: 'write' }, 'READ', async () => 'must be denied'), /FORBIDDEN/);
});

test('tenant ownership or member management without host grant authority cannot issue a grant', async () => {
  const noAuthority = { ...authority, allowedTargets: [], resourceActions: {} };
  const manager = await createIdentity('issue-tenant-manager');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('issue-root','issue-tenant-manager','ACTIVE',1)");
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES('issue-tenant-manager-grant','issue-tenant-manager','SUBTREE','issue-root',ARRAY['tenant:manage'],false,'ACTIVE',1)`);
  await new PgManagementPolicy(fixture.pool).checkManagement(manager.context, 'issue-root', 'tenant:manage');
  const before = await fixture.pool.query("SELECT (SELECT count(*)::int FROM foundation.access_grant WHERE subject_id='issue-recipient') AS grants,(SELECT count(*)::int FROM foundation.audit WHERE action='business-grant.issue') AS audits,(SELECT count(*)::int FROM foundation.outbox WHERE type='business-grant.issue') AS events");
  await assert.rejects(service(policyFor(() => noAuthority)).issueGrant(issuer.context, command()), /FORBIDDEN/);
  for (const denied of [
    command({ subjectId: 'issue-tenant-manager' }),
    command({ subjectId: 'issue-recipient' }),
    command({ actions: ['read', 'write'] }),
    command({ expiresAt: new Date(Date.now() + 7_200_000).toISOString() }),
  ]) {
    await assert.rejects(service(policyFor(() => noAuthority)).issueGrant(manager.context, denied), /FORBIDDEN/);
  }
  const after = await fixture.pool.query("SELECT (SELECT count(*)::int FROM foundation.access_grant WHERE subject_id='issue-recipient') AS grants,(SELECT count(*)::int FROM foundation.audit WHERE action='business-grant.issue') AS audits,(SELECT count(*)::int FROM foundation.outbox WHERE type='business-grant.issue') AS events");
  assert.deepEqual(after.rows[0], before.rows[0]);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.access_grant WHERE issued_by='issue-tenant-manager'")).rows[0]?.n, 0);
});

test('runtime malformed identifiers fail with a domain validation error', async () => {
  for (const malformed of [
    { subjectId: 17 },
    { targetTenantId: 17 },
    { resource: 17 },
  ]) {
    await assert.rejects(
      service(policyFor(() => authority)).issueGrant(issuer.context, command(malformed as unknown as Partial<IssueBusinessGrantCommand>)),
      (error: unknown) => error instanceof Error && error.message === 'INVALID_INPUT',
    );
  }
});

test('issuance applies its configured PostgreSQL lock timeout to the tenant tree lock', async () => {
  const client = await fixture.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(73001,1)');
    await assert.rejects(
      new PgAccessGrantIssuanceService(fixture.pool, { grantAuthorityPolicy: policyFor(() => authority), lockTimeoutMs: 25 })
        .issueGrant(issuer.context, command()),
      (error: unknown) => (error as { code?: string }).code === '55P03',
    );
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('concurrent issuance preserves both independent business grants', async () => {
  await createIdentity('issue-recipient-a');
  await createIdentity('issue-recipient-b');
  const grants = await Promise.all([
    service(policyFor(() => authority)).issueGrant(issuer.context, command({ subjectId: 'issue-recipient-a' })),
    service(policyFor(() => authority)).issueGrant(issuer.context, command({ subjectId: 'issue-recipient-b' })),
  ]);
  assert.notEqual(grants[0].id, grants[1].id);
  const persisted = await fixture.pool.query(
    "SELECT subject_id FROM foundation.access_grant WHERE id=ANY($1::text[]) ORDER BY subject_id",
    [grants.map(grant => grant.id)],
  );
  assert.deepEqual(persisted.rows.map(row => row.subject_id), ['issue-recipient-a', 'issue-recipient-b']);
});

test('grant target, actions, expiry, descendant, self-grant and wildcard expansion all fail closed', async () => {
  const before = await fixture.pool.query("SELECT (SELECT count(*)::int FROM foundation.access_grant WHERE issued_by='issue-issuer') AS grants,(SELECT count(*)::int FROM foundation.audit WHERE action='business-grant.issue') AS audits");
  const cases = [
    { name: 'target', input: { targetTenantId: 'issue-other' } },
    { name: 'action', input: { actions: ['write'] } },
    { name: 'descendants', input: { includeDescendants: true } },
    { name: 'expiry ceiling', input: { expiresAt: new Date(Date.parse(maxExpiresAt) + 1).toISOString() } },
    { name: 'expired', input: { expiresAt: new Date(Date.now() - 1000).toISOString() } },
    { name: 'self grant', input: { subjectId: 'issue-issuer' } },
    { name: 'wildcard resource', input: { resource: '*' } },
    { name: 'wildcard action', input: { actions: ['*'] } },
    { name: 'duplicate action', input: { actions: ['read', 'read'] } },
  ];
  for (const item of cases) {
    await assert.rejects(service(policyFor(() => authority)).issueGrant(issuer.context, command(item.input)), /FORBIDDEN/, item.name);
  }
  const after = await fixture.pool.query("SELECT (SELECT count(*)::int FROM foundation.access_grant WHERE issued_by='issue-issuer') AS grants,(SELECT count(*)::int FROM foundation.audit WHERE action='business-grant.issue') AS audits");
  assert.deepEqual(after.rows[0], before.rows[0]);
});

test('grant creation API binds the path, reauthorizes idempotent replay, and emits one grant event', async () => {
  let authorized = true;
  let policyCalls = 0;
  const grantService = service(policyFor(() => {
    policyCalls++;
    return authorized ? authority : { ...authority, allowedTargets: [], resourceActions: {} };
  }));
  const handler = createTenantAccessGrantApiHandlers(grantService, new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 })).post_api_v1_tenants_tenantId_access_grants;
  const expiryBase = new Date(Date.now() + 5 * 60_000).toISOString().slice(0, 19);
  const expiresAt = `${expiryBase}.123456Z`;
  const invocation = {
    operationId: 'post_api_v1_tenants_tenantId_access_grants' as const,
    actor: issuer.context,
    requestId: 'grant-api-request-1',
    path: { tenantId: 'issue-root' },
    headers: { 'Idempotency-Key': 'grant-api-key' },
    body: { subjectId: recipient.context.subjectId, targetTenantId: 'issue-root', resource: 'reports', actions: ['read'], expiresAt },
  };
  const first = await handler(invocation);
  const firstDto = first.body as Record<string, unknown>;
  const replay = await handler({ ...invocation, requestId: 'grant-api-request-2',
    body: { ...invocation.body, expiresAt: expiresAt.replace(/Z$/, '+00:00') } });
  assert.equal(first.status, 201);
  assert.deepEqual(replay.body, first.body);
  assert.equal('validFrom' in firstDto, false);
  assert.equal(policyCalls, 2);

  await assert.rejects(handler({ ...invocation, body: { ...invocation.body, actions: ['read', 'write'] } }), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(handler({ ...invocation, path: { tenantId: 'issue-other' } }), /INVALID_INPUT/);
  const grantId = String(firstDto.id);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.access_grant WHERE id=$1', [grantId])).rows[0]?.n, 1);
  const events = await fixture.pool.query<{ audit_count: number; outbox_count: number; request_id: string }>(`SELECT
    (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id=$1 AND action='business-grant.issue') audit_count,
    (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id=$1 AND type='business-grant.issue') outbox_count,
    (SELECT request_id FROM foundation.audit WHERE aggregate_id=$1 AND action='business-grant.issue') request_id`, [`grant:${grantId}`]);
  assert.deepEqual(events.rows[0], { audit_count: 1, outbox_count: 1, request_id: 'grant-api-request-1' });

  authorized = false;
  await assert.rejects(handler({ ...invocation, requestId: 'grant-api-request-3' }), /FORBIDDEN/);
});

test('direct grant idempotency replay accepts equivalent expiry offsets but preserves microsecond differences', async () => {
  const idempotency = { key:'grant-equivalent-expiry-replay',inputHash:'b'.repeat(64) };
  const expiryBase = new Date(Date.now() + 5 * 60_000).toISOString().slice(0, 19);
  const firstExpiry = `${expiryBase}.123456Z`;
  const equivalentExpiry = `${expiryBase}.123456+00:00`;
  const differentMicrosecond = `${expiryBase}.123457Z`;
  const grantService = service(policyFor(() => authority));
  const first = await grantService.issueGrant(issuer.context,command({expiresAt:firstExpiry}),{idempotency});
  const replay = await grantService.issueGrant(issuer.context,command({expiresAt:equivalentExpiry}),{idempotency});
  assert.deepEqual(replay, first);
  await assert.rejects(grantService.issueGrant(issuer.context,command({expiresAt:differentMicrosecond}),{idempotency}),/CONFLICT/);
});

test('direct grant idempotency replay rejects a changed expiry even when the caller reuses its hash', async () => {
  const idempotency = { key:'grant-expiry-replay',inputHash:'a'.repeat(64) };
  const firstExpiry = new Date(Date.now() + 5 * 60_000).toISOString();
  const changedExpiry = new Date(Date.parse(firstExpiry) + 60_000).toISOString();
  await service(policyFor(() => authority)).issueGrant(issuer.context,command({expiresAt:firstExpiry}),{idempotency});
  await assert.rejects(service(policyFor(() => authority)).issueGrant(issuer.context,command({expiresAt:changedExpiry}),{idempotency}),/CONFLICT/);
});

test('PATCH grant persists one authorized snapshot, drains old permits, and resumes the same job', async () => {
  const created = await service(policyFor(() => authority)).issueGrant(issuer.context,command());
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const permits = new PgBusinessPermitService(fixture.pool,{lockTimeoutMs:100,effectAdapters:[{
    providerId:'grant-patch-provider',async execute() { throw new Error('unknown external outcome'); },async resolve() { return resolution; },
  }]});
  const effect = await permits.runAuthorizedEffect(recipient.context,{targetTenantId:'issue-root',resource:'reports',action:'read'},'grant-patch-provider');
  assert.equal(effect.status,'UNKNOWN');
  const patchAuthority: GrantAuthority = {...authority,resourceActions:{reports:['read','write']}};
  const grantService = service(policyFor(() => patchAuthority));
  const api = createTenantAccessGrantApiHandlers(grantService,new PgAccessGrantAdministrationService(fixture.pool,{lockTimeoutMs:100}));
  const invoke = (requestId: string, actions: readonly string[] = ['read','write']) => api.patch_api_v1_tenants_tenantId_access_grants_recordId_({
    operationId:'patch_api_v1_tenants_tenantId_access_grants_recordId_',actor:issuer.context,requestId,
    path:{tenantId:'issue-root',recordId:created.id},query:{},headers:{},
    body:{expectedVersion:1,actions},
  } as never);

  const pending = await invoke('grant-patch-first-request');
  assert.equal(pending.status,202);
  const pendingJob = pending.body as {id:string;type:string;requestId:string};
  assert.equal(pendingJob.type,'GRANT_UPDATE');
  assert.equal(pendingJob.requestId,'grant-patch-first-request');
  const jobReader = new PgTenantJobQueryService(fixture.pool);
  const projected = await jobReader.get(issuer.context,pendingJob.id);
  assert.equal(projected.type,'GRANT_UPDATE');
  assert.equal(projected.requestId,'grant-patch-first-request');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.grant_patch_intent WHERE intent_id=$1',[pendingJob.id])).rows[0]!.n,1);
  const sameIntentReplay = await invoke('grant-patch-same-intent-replay');
  assert.equal(sameIntentReplay.status,202);
  assert.equal((sameIntentReplay.body as {id:string}).id,pendingJob.id);
  assert.equal((sameIntentReplay.body as {requestId:string}).requestId,'grant-patch-first-request');
  await assert.rejects(invoke('grant-patch-conflicting-request',['read']),/CONFLICT/);

  resolution='SUCCEEDED';
  assert.equal((await permits.reconcileEffect(effect.effectId)).status,'SUCCEEDED');
  const resumed = await invoke('grant-patch-retry-request');
  assert.equal(resumed.status,200);
  assert.deepEqual((resumed.body as {actions:readonly string[]}).actions,['read','write']);
  assert.equal((resumed.body as {version:number}).version,2);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='GRANT' AND operation='GRANT_PATCH' AND target_id=$1",[created.id])).rows[0]!.n,1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='business-grant.update' AND request_id='grant-patch-first-request'",[`grant:${created.id}`])).rows[0]!.n,1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1 AND type='business-grant.update'",[`grant:${created.id}`])).rows[0]!.n,1);
  assert.equal((await jobReader.get(issuer.context,pendingJob.id)).state,'COMPLETED');
});

test('PATCH grant rejects wrong path, stale version, and a resulting scope outside host authority', async () => {
  const created = await service(policyFor(() => authority)).issueGrant(issuer.context,command());
  const grantService = service(policyFor(() => authority));
  const api = createTenantAccessGrantApiHandlers(grantService,new PgAccessGrantAdministrationService(fixture.pool));
  const invoke = (tenantId: string, expectedVersion: number, actions: readonly string[]) => api.patch_api_v1_tenants_tenantId_access_grants_recordId_({
    operationId:'patch_api_v1_tenants_tenantId_access_grants_recordId_',actor:issuer.context,requestId:'grant-patch-negative',
    path:{tenantId,recordId:created.id},query:{},headers:{},body:{expectedVersion,actions},
  } as never);
  await assert.rejects(invoke('issue-other',1,['read']),/NOT_FOUND/);
  await assert.rejects(invoke('issue-root',2,['read']),/VERSION_CONFLICT/);
  await assert.rejects(invoke('issue-root',1,['write']),/FORBIDDEN/);
  assert.equal((await fixture.pool.query('SELECT state,version FROM foundation.access_grant WHERE id=$1',[created.id])).rows[0]!.version,1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE kind='GRANT' AND target_id=$1",[created.id])).rows[0]!.n,0);
});

test('access grant query API returns stable bounded pages for an authorized target tenant', async () => {
  const grantAdmin = new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  assert.throws(() => grantAdmin.listTenantGrants({ ...issuer.context }, 'issue-root'), /UNTRUSTED_CONTEXT/);
  const handlers = createTenantAccessGrantApiHandlers(service(policyFor(() => authority)), grantAdmin);
  const handler = handlers.get_api_v1_tenants_tenantId_access_grants;
  const invocation = {
    operationId: 'get_api_v1_tenants_tenantId_access_grants' as const,
    actor: issuer.context,
    requestId: 'grant-list-page-1',
    path: { tenantId: 'issue-root' },
    headers: {},
    query: { limit: 1 },
  };
  const first = await handler(invocation);
  const firstBody = first.body as { items: readonly Record<string, unknown>[]; nextCursor: string | null; requestId: string };
  assert.equal(first.status, 200);
  assert.equal(firstBody.items.length, 1);
  assert.equal(firstBody.requestId, 'grant-list-page-1');
  assert.equal('validFrom' in firstBody.items[0]!, false);
  assert.ok(firstBody.nextCursor);
  const second = await handler({ ...invocation, requestId: 'grant-list-page-2', query: { limit: 1, cursor: firstBody.nextCursor! } });
  const secondBody = second.body as { items: readonly Record<string, unknown>[]; nextCursor: string | null };
  assert.equal(secondBody.items.length, 1);
  assert.notEqual(secondBody.items[0]?.id, firstBody.items[0]?.id);

  const historyRecipient = await createIdentity(`grant-history-${randomUUID()}`);
  const revokedGrant = await service(policyFor(() => authority)).issueGrant(issuer.context,
    command({ subjectId: historyRecipient.context.subjectId }));
  await grantAdmin.revokeGrant(issuer.context, revokedGrant.id, { expectedVersion: 1, targetTenantId: 'issue-root' });
  const historyPage = await grantAdmin.listTenantGrants(issuer.context, 'issue-root', 100);
  assert.equal(historyPage.items.find(item => item.id === revokedGrant.id)?.state, 'REVOKED');

  await assert.rejects(grantAdmin.listTenantGrants(issuer.context, 'issue-other', 1, firstBody.nextCursor!), /INVALID_INPUT/);
});

test('policy may explicitly allow descendants and self-grant, while audit failure rolls back the grant', async () => {
  const explicit: GrantAuthority = { ...authority, includeDescendants: true, allowSelfGrant: true };
  const created = await service(policyFor(() => explicit)).issueGrant(issuer.context, command({ subjectId: 'issue-issuer', includeDescendants: true }));
  const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 100 });
  assert.equal(await permits.runAuthorizedOperation(issuer.context, { targetTenantId: 'issue-child', resource: 'reports', action: 'read' }, 'READ', async () => 'self descendant grant'), 'self descendant grant');

  const eventCount = (await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE type='business-grant.issue'")).rows[0].n;
  await fixture.pool.query(`CREATE FUNCTION foundation.reject_grant_issue_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='business-grant.issue' THEN RAISE EXCEPTION 'audit insert rejected'; END IF; RETURN NEW; END $$`);
  await fixture.pool.query('CREATE TRIGGER reject_grant_issue_audit BEFORE INSERT ON foundation.audit FOR EACH ROW EXECUTE FUNCTION foundation.reject_grant_issue_audit()');
  await assert.rejects(service(policyFor(() => authority)).issueGrant(issuer.context, { ...command(), subjectId: 'issue-rollback-recipient' }));
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.access_grant WHERE subject_id='issue-rollback-recipient'")).rows[0].n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE type='business-grant.issue'")).rows[0].n, eventCount);
  assert.ok(created.id);
});
