import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { GrantAuthority, GrantAuthorityPolicy, IssueBusinessGrantCommand } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgAccessGrantIssuanceService, PgBusinessPermitService, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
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
  const before = await fixture.pool.query("SELECT (SELECT count(*)::int FROM foundation.access_grant WHERE subject_id='issue-recipient') AS grants,(SELECT count(*)::int FROM foundation.audit WHERE action='business-grant.issue') AS audits,(SELECT count(*)::int FROM foundation.outbox WHERE type='business-grant.issue') AS events");
  await assert.rejects(service(policyFor(() => noAuthority)).issueGrant(issuer.context, command()), /FORBIDDEN/);
  const after = await fixture.pool.query("SELECT (SELECT count(*)::int FROM foundation.access_grant WHERE subject_id='issue-recipient') AS grants,(SELECT count(*)::int FROM foundation.audit WHERE action='business-grant.issue') AS audits,(SELECT count(*)::int FROM foundation.outbox WHERE type='business-grant.issue') AS events");
  assert.deepEqual(after.rows[0], before.rows[0]);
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
