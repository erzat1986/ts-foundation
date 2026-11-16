import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { BootstrapService, MembershipService, AdministratorService } from '../../packages/tenant-core/src/index.js';
import { PgUnitOfWork, PgSessionIdentityAdapter, PgManagementPolicy } from '../../packages/tenant-postgres/src/index.js';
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
const members = new MembershipService(uow, policy, id, clock);
const admins = new AdministratorService(uow, policy, id, clock);

async function identity(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  return { token, verified: await sessions.verify(token) };
}
const first = await identity('first-owner');
const second = await identity('second-candidate');
let rootId = '';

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
  return { ...await sessions.verify(row.subject_id === first.verified.subjectId ? first.token : second.token), selectedTenantId: rootId };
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
  await assert.rejects(admins.revokeAdministrator(owner, ownerGrant), /LAST_PLATFORM_OWNER/);
  const ordinary = await identity('ordinary');
  await assert.rejects(admins.grantAdministrator({ ...ordinary.verified, selectedTenantId: rootId }, { subjectId: ordinary.verified.subjectId, scope: { type: 'PLATFORM' }, actions: ['*'], isOwner: true }), /FORBIDDEN/);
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
  await sessions.disableSubject(disabled.verified.subjectId);
  await assert.rejects(sessions.verify(disabled.token), /UNAUTHENTICATED/);
});

test('disabling the final effective owner is rejected; a disabled duplicate owner is not counted', async () => {
  const owner = await ownerContext();
  await assert.rejects(sessions.disableSubject(owner.subjectId), /LAST_PLATFORM_OWNER/);
  const disabled = await identity('inactive-owner');
  await sessions.disableSubject(disabled.verified.subjectId);
  await admins.grantAdministrator(owner, { subjectId: disabled.verified.subjectId, scope: { type: 'PLATFORM' }, actions: ['*'], isOwner: true });
  await assert.rejects(sessions.disableSubject(owner.subjectId), /LAST_PLATFORM_OWNER/);
});
