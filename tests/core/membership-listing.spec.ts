import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MembershipService } from '../../packages/tenant-core/src/application/membership.js';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { Membership } from '../../packages/tenant-core/src/model/administration.js';
import type { TransactionScope, UnitOfWork } from '../../packages/tenant-core/src/ports/index.js';

const actor: TenantContext = {
  subjectId: 'member-reader', sessionRef: 'session-reader', identityVersion: 1,
  verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'untrusted-tenant',
};

function setup(denied = false) {
  const rows: Membership[] = [
    { tenantId: 'tenant-a', subjectId: 'subject-a', state: 'ACTIVE', version: 1 },
    { tenantId: 'tenant-a', subjectId: 'subject-b', state: 'REVOKED', version: 2 },
    { tenantId: 'tenant-a', subjectId: 'subject-c', state: 'ACTIVE', version: 1 },
  ];
  const checks: string[] = [];
  const uow = {
    async transaction<T>(work: (tx: TransactionScope) => Promise<T>): Promise<T> {
      const tx = {
        identities: { async verifyIdentity() {} },
        tenants: { async get(tenantId: string) { return tenantId === 'tenant-a' ? { id: tenantId } : null; } },
        management: { async checkManagement(_actor: TenantContext, tenantId: string, action: string) {
          checks.push(`${tenantId}:${action}`);
          if (denied) throw new TenantError('FORBIDDEN');
        } },
        membershipQueries: { async listByTenantPage(tenantId: string, limit: number, after?: string) {
          return rows.filter(row => row.tenantId === tenantId && (after === undefined || row.subjectId > after))
            .sort((a, b) => a.subjectId < b.subjectId ? -1 : a.subjectId > b.subjectId ? 1 : 0).slice(0, limit);
        } },
      };
      return work(tx as unknown as TransactionScope);
    },
  } as UnitOfWork;
  const service = new MembershipService(uow, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' }, {} as never);
  return { service, checks };
}

test('tenant membership pages preserve stable keyset order and include inactive records', async () => {
  const { service, checks } = setup();
  const first = await service.listTenantMembers(actor, 'tenant-a', 2);
  assert.deepEqual(first.items.map(row => row.subjectId), ['subject-a', 'subject-b']);
  assert.equal(first.items[1]!.state, 'REVOKED');
  assert.ok(first.nextCursor);
  const second = await service.listTenantMembers(actor, 'tenant-a', 2, first.nextCursor!);
  assert.deepEqual(second.items.map(row => row.subjectId), ['subject-c']);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(checks, ['tenant-a:member:read', 'tenant-a:member:read']);
});

test('tenant membership cursors cannot be reused across tenants or malformed limits accepted', async () => {
  const { service } = setup();
  const first = await service.listTenantMembers(actor, 'tenant-a', 1);
  await assert.rejects(service.listTenantMembers(actor, 'tenant-b', 1, first.nextCursor!), /INVALID_INPUT/);
  await assert.rejects(service.listTenantMembers(actor, 'tenant-a', 101), /INVALID_INPUT/);
  await assert.rejects(service.listTenantMembers(actor, 'tenant-a', 1, '%'), /INVALID_INPUT/);
});

test('tenant membership listing rechecks identity and requires explicit tenant read permission', async () => {
  const { service, checks } = setup(true);
  await assert.rejects(service.listTenantMembers(actor, 'tenant-a'), /FORBIDDEN/);
  assert.deepEqual(checks, ['tenant-a:member:read']);
});

test('tenant membership listing returns NOT_FOUND for an authorized nonexistent tenant', async () => {
  const { service, checks } = setup();
  await assert.rejects(service.listTenantMembers(actor, 'tenant-b'), /NOT_FOUND/);
  assert.deepEqual(checks, ['tenant-b:member:read']);
});

test('adding a member uses one immutable actor snapshot across identity, authorization and audit awaits', async () => {
  let resumeVerification!: () => void;
  const verification = new Promise<void>(resolve => { resumeVerification = resolve; });
  const observed: string[] = [];
  const uow = {
    async transaction<T>(work: (tx: TransactionScope) => Promise<T>): Promise<T> {
      const tx = {
        identities: {
          async verifyIdentity(identity: TenantContext) {
            observed.push(`verify:${identity.subjectId}:${Object.isFrozen(identity)}`);
            await verification;
          },
          async assertMembershipNotPending() {},
          async addMember(tenantId: string, subjectId: string): Promise<Membership> {
            return { tenantId, subjectId, state: 'ACTIVE', version: 1 };
          },
        },
        tenants: { async lockTree() {} },
        management: {
          async checkManagement(identity: TenantContext) {
            observed.push(`authorize:${identity.subjectId}:${Object.isFrozen(identity)}`);
          },
        },
        async appendAudit(entry: { readonly actorId: string }) { observed.push(`audit:${entry.actorId}`); },
        async appendOutbox() {},
      };
      return work(tx as unknown as TransactionScope);
    },
  } as UnitOfWork;
  const service = new MembershipService(uow, () => 'member-event',
    { now: () => '2026-01-01T00:00:00.000Z' }, {} as never);
  const mutableActor = { ...actor };
  const pending = service.addMember(mutableActor, 'tenant-a', 'subject-new');
  mutableActor.subjectId = 'operator-after-start';
  resumeVerification();
  await pending;
  assert.deepEqual(observed, [
    'verify:member-reader:true',
    'authorize:member-reader:true',
    'audit:member-reader',
  ]);
});

test('membership removal rejects malformed options and IDs before opening a transaction', async () => {
  let opened = 0;
  const service = new MembershipService({ async transaction() { opened++; throw new Error('must not open'); } },
    () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' }, {} as never);
  const invalidInputs: [unknown, unknown, unknown][] = [
    ['tenant-a', 'subject-a', null],
    ['tenant-a', 'subject-a', 7],
    [42, 'subject-a', {}],
    ['tenant-a', {}, {}],
  ];

  for (const [tenantId, subjectId, options] of invalidInputs) {
    await assert.rejects(service.removeMember(actor, tenantId as never, subjectId as never, options as never),
      (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  }
  assert.equal(opened, 0);
});
