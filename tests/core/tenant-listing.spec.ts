import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Tenant, TenantContext, TransactionScope, UnitOfWork } from '../../packages/tenant-core/src/index.js';
import { TenantRegistry } from '../../packages/tenant-core/src/application/tenant-registry.js';

const actor: TenantContext = {
  subjectId: 'listing-subject', sessionRef: 'listing-session', identityVersion: 2,
  verifiedAt: '2026-11-20T00:00:00.000Z', selectedTenantId: 'selected',
};
const tenant = (id: string): Tenant => ({ id, parentId: null, name: id, localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED', version: 1 });

test('lists only the actor-authorized bounded page and advances with the last returned id', async () => {
  let identityChecks = 0;
  const order: string[] = [];
  const requests: unknown[][] = [];
  const rows = [tenant('tenant-a'), tenant('tenant-b'), tenant('tenant-c')].map(item => ({ ...item, effectiveActive: false, blockingAncestorId: null, leaf: true }));
  const tx = {
    identities: { async verifyIdentity(identity: TenantContext) { order.push('identity'); identityChecks += 1; assert.equal(identity.subjectId, actor.subjectId); } },
    tenants: {
      async lockTreeShared() { order.push('tree-lock'); },
      async listManaged(...args: unknown[]) { order.push('list'); requests.push(args); return rows; },
    },
  } as unknown as TransactionScope;
  const uow: UnitOfWork = { async transaction(work) { return work(tx); } };
  const service = new TenantRegistry(uow, { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });

  const page = await service.listManaged(actor, 2);

  assert.equal(identityChecks, 1);
  assert.deepEqual(order.slice(0, 3), ['identity', 'tree-lock', 'list']);
  assert.deepEqual(requests[0], [actor.subjectId, 'tenant:read', null, 3, {}]);
  assert.deepEqual(page.items.map(item => item.id), ['tenant-a', 'tenant-b']);
  assert.ok(page.nextCursor && page.nextCursor !== 'tenant-b');
  await service.listManaged(actor, 2, page.nextCursor);
  assert.deepEqual(requests[1], [actor.subjectId, 'tenant:read', 'tenant-b', 3, {}]);
  await assert.rejects(service.listManaged(actor, 2, page.nextCursor!, { search: 'different' }), /INVALID_INPUT/);
});

test('rejects invalid page bounds before opening a transaction', async () => {
  let opened = 0;
  const service = new TenantRegistry({ async transaction() { opened += 1; throw new Error('must not open'); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });

  await assert.rejects(service.listManaged(actor, 101), /INVALID_INPUT/);
  assert.equal(opened, 0);
});

test('tenant description updates enforce the 2000-character metadata bound before opening a transaction', async () => {
  let opened = 0;
  const service = new TenantRegistry({ async transaction() { opened += 1; throw new Error('must not open'); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });

  await assert.rejects(service.updateTenantMetadata(actor, 'tenant-a', { expectedVersion: 1, description: 'x'.repeat(2001) }), /INVALID_INPUT/);
  assert.equal(opened, 0);
});

test('updates tenant metadata under the current authorization and version in one transaction', async () => {
  const current = tenant('tenant-meta');
  const events: unknown[] = [];
  const actions: string[] = [];
  let identityChecks = 0;
  const tx = {
    identities: { async verifyIdentity() { identityChecks += 1; } },
    management: { async checkManagement(_actor: TenantContext, _id: string, action: string) { actions.push(action); }, async checkPlatform() {} },
    tenants: {
      async lockTree() {}, async get(id: string) { return id === current.id ? current : null; },
      async getReadView(id: string) { return id === current.id ? { ...current, name: 'Renamed tenant', orderKey: 'custom-order', description: 'details', version: 2, effectiveActive: false, blockingAncestorId: null, leaf: true } : null; },
      async updateVersioned(updated: Tenant, expectedVersion: number) {
        assert.equal(expectedVersion, 1);
        assert.deepEqual(updated, { ...current, name: 'Renamed tenant', orderKey: 'custom-order', description: 'details', version: 2 });
      },
    },
    async appendAudit(entry: unknown) { events.push(entry); },
    async appendOutbox(entry: unknown) { events.push(entry); },
  } as unknown as TransactionScope;
  const uow: UnitOfWork = { async transaction(work) { return work(tx); } };
  const service = new TenantRegistry(uow, { async checkManagement() {}, async checkPlatform() {} },
    () => 'event-meta', { now: () => '2026-11-20T00:00:00.000Z' });

  const updated = await service.updateTenantMetadata(actor, current.id, {
    expectedVersion: 1, name: ' Renamed tenant ', orderKey: ' custom-order ', description: 'details', requestId: 'request-meta',
  });

  assert.equal(identityChecks, 1);
  assert.deepEqual(actions, ['tenant:manage']);
  assert.deepEqual(updated, { ...current, name: 'Renamed tenant', orderKey: 'custom-order', description: 'details', version: 2, effectiveActive: false, blockingAncestorId: null, leaf: true });
  assert.equal((events[0] as { requestId: string }).requestId, 'request-meta');
  assert.equal((events[1] as { type: string }).type, 'tenant.metadata.updated');
});

test('tenant metadata update keeps validated fields when the caller mutates the command during identity verification', async () => {
  let continueIdentityCheck!: () => void;
  const identityCheck = new Promise<void>(resolve => { continueIdentityCheck = resolve; });
  const current = tenant('tenant-snapshot');
  let updatedTenant: Tenant | undefined;
  let auditRequestId: string | undefined;
  const tx = {
    identities: { async verifyIdentity() { await identityCheck; } },
    management: { async checkManagement() {}, async checkPlatform() {} },
    tenants: {
      async lockTree() {}, async get() { return current; },
      async updateVersioned(value: Tenant) { updatedTenant = value; },
      async getReadView() { return { ...current, ...(updatedTenant ?? {}), effectiveActive: false, blockingAncestorId: null, leaf: true }; },
    },
    async appendAudit(event: { requestId: string }) { auditRequestId = event.requestId; },
    async appendOutbox() {},
  } as unknown as TransactionScope;
  const service = new TenantRegistry({ async transaction(work) { return work(tx); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'event-snapshot', { now: () => '2026-11-20T00:00:00.000Z' });
  const command = { expectedVersion: 1, name: 'Valid name', requestId: 'valid-request' };
  const pending = service.updateTenantMetadata(actor, current.id, command);
  command.name = '';
  command.requestId = 'changed-request';
  continueIdentityCheck();
  await pending;
  assert.equal(updatedTenant?.name, 'Valid name');
  assert.equal(auditRequestId, 'valid-request');
});

test('managed tenant listing keeps validated filters when the caller mutates them during identity verification', async () => {
  let continueIdentityCheck!: () => void;
  const identityCheck = new Promise<void>(resolve => { continueIdentityCheck = resolve; });
  let repositoryFilters: unknown;
  const tx = {
    identities: { async verifyIdentity() { await identityCheck; } },
    tenants: {
      async lockTreeShared() {},
      async listManaged(_subjectId: string, _action: string, _cursor: string | null, _limit: number, filters: unknown) {
        repositoryFilters = filters;
        return [];
      },
    },
  } as unknown as TransactionScope;
  const service = new TenantRegistry({ async transaction(work) { return work(tx); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });
  const filters = { search: 'alpha' };
  const pending = service.listManaged(actor, 20, undefined, filters);
  filters.search = '';
  continueIdentityCheck();
  await pending;
  assert.deepEqual(repositoryFilters, { search: 'alpha' });
});

test('managed tenant listing keeps the entry actor when the caller mutates context during identity verification', async () => {
  let continueIdentityCheck!: () => void;
  let identityCheckStarted!: () => void;
  const identityCheck = new Promise<void>(resolve => { continueIdentityCheck = resolve; });
  const started = new Promise<void>(resolve => { identityCheckStarted = resolve; });
  const identitySubjects: string[] = [];
  const repositorySubjects: string[] = [];
  const tx = {
    identities: { async verifyIdentity(got: TenantContext) { identitySubjects.push(got.subjectId); identityCheckStarted(); await identityCheck; } },
    tenants: { async lockTreeShared() {}, async listManaged(subjectId: string) { repositorySubjects.push(subjectId); return []; } },
  } as unknown as TransactionScope;
  const service = new TenantRegistry({ async transaction(work) { return work(tx); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });
  const mutableActor = { ...actor };
  const pending = service.listManaged(mutableActor);
  await started;
  mutableActor.subjectId = 'changed-during-identity-check';
  continueIdentityCheck();
  await pending;
  assert.deepEqual(identitySubjects, [actor.subjectId]);
  assert.deepEqual(repositorySubjects, [actor.subjectId]);
});

test('tenant metadata update keeps the entry actor across identity verification and audit', async () => {
  let continueIdentityCheck!: () => void;
  let identityCheckStarted!: () => void;
  const identityCheck = new Promise<void>(resolve => { continueIdentityCheck = resolve; });
  const started = new Promise<void>(resolve => { identityCheckStarted = resolve; });
  const current = tenant('tenant-actor-snapshot');
  const identitySubjects: string[] = [];
  const authorizedSubjects: string[] = [];
  const auditedSubjects: string[] = [];
  const tx = {
    identities: { async verifyIdentity(got: TenantContext) { identitySubjects.push(got.subjectId); identityCheckStarted(); await identityCheck; } },
    management: { async checkManagement(got: TenantContext) { authorizedSubjects.push(got.subjectId); }, async checkPlatform() {} },
    tenants: {
      async lockTree() {}, async get() { return current; },
      async updateVersioned() {},
      async getReadView() { return { ...current, effectiveActive: false, blockingAncestorId: null, leaf: true }; },
    },
    async appendAudit(event: { actorId: string }) { auditedSubjects.push(event.actorId); },
    async appendOutbox() {},
  } as unknown as TransactionScope;
  const service = new TenantRegistry({ async transaction(work) { return work(tx); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'event-actor-snapshot', { now: () => '2026-11-20T00:00:00.000Z' });
  const mutableActor = { ...actor };
  const pending = service.updateTenantMetadata(mutableActor, current.id, { expectedVersion: 1, name: 'Renamed' });
  await started;
  mutableActor.subjectId = 'changed-during-identity-check';
  continueIdentityCheck();
  await pending;
  assert.deepEqual(identitySubjects, [actor.subjectId]);
  assert.deepEqual(authorizedSubjects, [actor.subjectId]);
  assert.deepEqual(auditedSubjects, [actor.subjectId]);
});
