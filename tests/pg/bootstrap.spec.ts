import { Pool } from 'pg';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { BootstrapService, AdministratorService } from '../../packages/tenant-core/src/index.js';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgUnitOfWork, PgSessionIdentityAdapter, PgManagementPolicy, PgMembershipService, PgIdentityAdministrationService } from '../../packages/tenant-postgres/src/index.js';
import { PgTenantBootstrapService } from '../../packages/tenant-postgres/src/bootstrap-service.js';
import { createPgFixture } from './fixture.js';
const fixture = await createPgFixture();
after(() => fixture.close());
const uow = new PgUnitOfWork(fixture.pool);
const sessions = new PgSessionIdentityAdapter(fixture.pool);
const policy = new PgManagementPolicy(fixture.pool);
let seq = 0;
const id = () => `auth-${++seq}`;
const clock = { now: () => new Date().toISOString() };
const bootstrap = new BootstrapService(uow, id, clock);
const members = new PgMembershipService(fixture.pool);
const admins = new AdministratorService(uow, id, clock);
const identityAdministration = new PgIdentityAdministrationService(fixture.pool);

async function identity(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  return { token, verified: await sessions.verify(token) };
}
const first = await identity('first-owner');
const second = await identity('second-candidate');
let rootId = '';

test('bootstrap rejects non-string root names with a domain input error before opening a transaction', async () => {
  await assert.rejects(
    bootstrap.bootstrapOnce(first.verified, null as unknown as string),
    error => error instanceof TenantError && error.code === 'INVALID_INPUT',
  );
});

test('PostgreSQL bootstrap facade rejects a null clock as invalid configuration', () => {
  assert.throws(() => new PgTenantBootstrapService(fixture.pool, { clock: null as never }), /INVALID_INPUT/);
});

test('T01 concurrent bootstrap has one winner and no partial root/owner/audit', async () => {
  const results = await Promise.allSettled([bootstrap.bootstrapOnce(first.verified, 'Root'), bootstrap.bootstrapOnce(second.verified, 'OtherRoot')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  // 后续断言不依赖调度器选择哪位候选。
  const owner = await fixture.pool.query("SELECT subject_id FROM foundation.administrator WHERE is_owner AND state='ACTIVE'");
  assert.equal(owner.rows.length, 1);
  const roots = await fixture.pool.query('SELECT id FROM foundation.tenant WHERE parent_id IS NULL');
  assert.equal(roots.rows.length, 1); rootId = roots.rows[0].id;
  for (const table of ['audit','outbox']) assert.equal((await fixture.pool.query(`SELECT count(*)::int AS n FROM foundation.${table}`)).rows[0].n, 1);
});
async function ownerContext() {
  const row = (await fixture.pool.query("SELECT subject_id FROM foundation.administrator WHERE is_owner AND state='ACTIVE' LIMIT 1")).rows[0];
  const token = row.subject_id === first.verified.subjectId ? first.token : second.token;
  return new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(token, rootId);
}
test('T09 member identity is per tenant; ordinary membership grants no admin rights', async () => {
  const owner = await ownerContext();
  const user = await identity('multi-user');
  await uow.transaction(async tx => {
    await tx.tenants.insert({ id: 'other-tenant', parentId: null, name: 'Other', localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED', version: 1 });
    await tx.tenants.insertClosure('other-tenant', null, []);
  });
  await members.addMember(owner, rootId, user.verified.subjectId);
  await members.addMember(owner, 'other-tenant', user.verified.subjectId);
  assert.equal((await members.listOwnMemberships(user.verified)).length, 2);
  const actor = { ...user.verified, selectedTenantId: rootId };
  await assert.rejects(policy.checkManagement(actor, rootId, 'tenant:manage'), /FORBIDDEN/);
  await admins.grantAdministrator(owner, { subjectId: user.verified.subjectId, scope: { type: 'SUBTREE', tenantId: 'other-tenant' }, actions: ['tenant:manage'], isOwner: false });
  await policy.checkManagement(actor, 'other-tenant', 'tenant:manage');
  await assert.rejects(policy.checkManagement(actor, rootId, 'tenant:manage'), /FORBIDDEN/);
  await members.removeMember(owner, rootId, user.verified.subjectId);
  assert.equal((await members.listOwnMemberships(user.verified)).length, 1);
});
test('T37 cannot remove final platform owner or self-elevate from ordinary membership', async () => {
  const owner = await ownerContext();
  const ownerGrant = (await fixture.pool.query("SELECT id FROM foundation.administrator WHERE is_owner AND state='ACTIVE'")).rows[0].id;
  const beforeOwnerRevoke = await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.administrator) administrators,
    (SELECT count(*)::int FROM foundation.audit) audits,
    (SELECT count(*)::int FROM foundation.outbox) events`);
  await assert.rejects(admins.revokeAdministrator(owner, ownerGrant), /LAST_PLATFORM_OWNER/);
  assert.deepEqual((await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.administrator) administrators,
    (SELECT count(*)::int FROM foundation.audit) audits,
    (SELECT count(*)::int FROM foundation.outbox) events`)).rows, beforeOwnerRevoke.rows,
  'rejecting removal of the final owner must leave administrator/audit/outbox unchanged');
  const ordinary = await identity('ordinary');
  await members.addMember(owner, rootId, ordinary.verified.subjectId);
  const beforeSelfElevation = await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.administrator) administrators,
    (SELECT count(*)::int FROM foundation.audit) audits,
    (SELECT count(*)::int FROM foundation.outbox) events`);
  await assert.rejects(admins.grantAdministrator({ ...ordinary.verified, selectedTenantId: rootId }, { subjectId: ordinary.verified.subjectId, scope: { type: 'PLATFORM' }, actions: ['*'], isOwner: true }), /FORBIDDEN/);
  assert.deepEqual((await fixture.pool.query(`SELECT
    (SELECT count(*)::int FROM foundation.administrator) administrators,
    (SELECT count(*)::int FROM foundation.audit) audits,
    (SELECT count(*)::int FROM foundation.outbox) events`)).rows, beforeSelfElevation.rows,
  'rejecting an ordinary member self-elevation must leave administrator/audit/outbox unchanged');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.administrator WHERE is_owner AND state='ACTIVE'")).rows[0].n, 1);
});
test('session verification rejects forged tokens, expiry and disabled subjects; tokens are not stored', async () => {
  await assert.rejects(sessions.verify({ admin: true, subjectId: 'first-owner' }), /UNAUTHENTICATED/);
  await assert.rejects(sessions.verify('forged-token'), /UNAUTHENTICATED/);
  const subject = await identity('expire-user');
  const hashes = await fixture.pool.query('SELECT token_hash FROM foundation.identity_session WHERE subject_id=$1', [subject.verified.subjectId]);
  assert.notEqual(hashes.rows[0].token_hash, subject.token);
  await fixture.pool.query("UPDATE foundation.identity_session SET expires_at=clock_timestamp()-interval '1 second' WHERE subject_id=$1", [subject.verified.subjectId]);
  await assert.rejects(sessions.verify(subject.token), /UNAUTHENTICATED/);
  const disabled = await identity('disabled-user');
  await identityAdministration.disableSubject(await ownerContext(), disabled.verified.subjectId);
  await assert.rejects(sessions.verify(disabled.token), /UNAUTHENTICATED/);
});

test('disabling the final effective owner is rejected; a disabled duplicate owner is not counted', async () => {
  const owner = await ownerContext();
  await assert.rejects(identityAdministration.disableSubject(owner, owner.subjectId), /LAST_PLATFORM_OWNER/);
  const disabled = await identity('inactive-owner');
  await identityAdministration.disableSubject(owner, disabled.verified.subjectId);
  await admins.grantAdministrator(owner, { subjectId: disabled.verified.subjectId, scope: { type: 'PLATFORM' }, actions: ['*'], isOwner: true });
  await assert.rejects(identityAdministration.disableSubject(owner, owner.subjectId), /LAST_PLATFORM_OWNER/);
});

test('external identity providers can revalidate without creating local sessions', async () => {
  const identity = { subjectId: 'external-subject', sessionRef: 'external-session', identityVersion: 7, verifiedAt: '2026-01-01T00:00:00Z' };
  await sessions.registerSubject(identity.subjectId);
  let active = true;
  const revalidate = async (candidate: typeof identity) => {
    if (!active || candidate.subjectId !== identity.subjectId || candidate.sessionRef !== identity.sessionRef || candidate.identityVersion !== identity.identityVersion) throw new Error('UNAUTHENTICATED');
  };
  const externalMembers = new PgMembershipService(fixture.pool, { identityRevalidator: revalidate });
  assert.deepEqual(await externalMembers.listOwnMemberships(identity), []);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.identity_session WHERE subject_id=$1', [identity.subjectId])).rows[0].n, 0);
  active = false;
  await assert.rejects(externalMembers.listOwnMemberships(identity), /UNAUTHENTICATED/);
});


test('owner revocation requires an owner-specific capability', async () => {
  const owner = await ownerContext();
  const another = await identity('another-owner');
  const grant = await admins.grantAdministrator(owner, { subjectId: another.verified.subjectId, scope: { type: 'PLATFORM' }, actions: ['*'], isOwner: true });
  const revoker = await identity('limited-revoker');
  await admins.grantAdministrator(owner, { subjectId: revoker.verified.subjectId, scope: { type: 'PLATFORM' }, actions: ['administrator:revoke'], isOwner: false });
  await assert.rejects(admins.revokeAdministrator({ ...revoker.verified, selectedTenantId: rootId }, grant.id), /FORBIDDEN/);
});
test('invalid administrator scope and duplicated action sets fail in the core contract', async () => {
  const owner = await ownerContext();
  for (const command of [
    { subjectId: owner.subjectId, scope: { type: 'SUBTREE' as const, tenantId: '' }, actions: ['tenant:read'], isOwner: false },
    { subjectId: owner.subjectId, scope: { type: 'PLATFORM' as const }, actions: ['tenant:read','tenant:read'], isOwner: false },
  ]) await assert.rejects(admins.grantAdministrator(owner, command), (e: unknown) => e instanceof Error && 'code' in e && e.code === 'INVALID_INPUT');
});
test('membership administration succeeds with a one-connection pool', async () => {
  const owner = await ownerContext();
  const limited = new Pool({ ...fixture.pool.options, max: 1, connectionTimeoutMillis: 250 });
  try {
    const service = new PgMembershipService(limited);
    await service.addMember(owner, rootId, first.verified.subjectId);
  } finally { await limited.end(); }
});
test('unknown identity disable is not reported as a successful change', async () => {
  await assert.rejects(identityAdministration.disableSubject(await ownerContext(), 'nonexistent-subject'), /NOT_FOUND/);
});
test('expired session cleanup is bounded and preserves active sessions', async () => {
  const owner = await ownerContext();
  assert.equal(await sessions.pruneExpiredSessions(1), 1);
  await sessions.verify(owner.subjectId === first.verified.subjectId ? first.token : second.token);
  await assert.rejects(sessions.pruneExpiredSessions(0), /INVALID_INPUT/);
});
