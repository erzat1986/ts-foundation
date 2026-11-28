import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Tenant, TenantContext, TransactionScope, UnitOfWork } from '../../packages/tenant-core/src/index.js';
import { TenantRegistry } from '../../packages/tenant-core/src/application/tenant-registry.js';

const actor: TenantContext = {
  subjectId: 'tree-page-subject', sessionRef: 'tree-page-session', identityVersion: 1,
  verifiedAt: '2026-11-20T00:00:00.000Z', selectedTenantId: 'root',
};
const tenant = (id: string): Tenant => ({ id, parentId: null, name: id, localState: 'ACTIVE', provisioningState: 'READY', isolationMode: 'SHARED', version: 1 });

test('pages a tenant tree with a query-bound depth/id cursor and preserves repository order', async () => {
  const requests: unknown[][] = [];
  const tx = {
    management: { async checkManagement() {}, async checkPlatform() {} },
    tenants: {
      async lockTreeShared() {},
      async getTreeVersion() { return 4; },
      async get(id: string) { return tenant(id); },
      async listTreePage(...args: unknown[]) { requests.push(args); return [
        { ...tenant('child-b'), effectiveActive: false, blockingAncestorId: null, depth: 1, leaf: false },
        { ...tenant('child-c'), effectiveActive: false, blockingAncestorId: null, depth: 1, leaf: true },
        { ...tenant('grandchild-a'), effectiveActive: false, blockingAncestorId: null, depth: 2, leaf: true },
      ]; },
    },
  } as unknown as TransactionScope;
  const uow: UnitOfWork = { async transaction(work) { return work(tx); } };
  const service = new TenantRegistry(uow, { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });

  const page = await service.listTreePage(actor, 'root', 'descendants', false, 2);

  assert.deepEqual(requests, [['root', 'descendants', false, null, 3]]);
  assert.deepEqual(page.items.map(item => item.id), ['child-b', 'child-c']);
  assert.ok(page.nextCursor && page.nextCursor !== 'child-c');
  await service.listTreePage(actor, 'root', 'descendants', false, 2, page.nextCursor);
  assert.deepEqual(requests[1], ['root', 'descendants', false, { id: 'child-c', depth: 1 }, 3]);
  await assert.rejects(service.listTreePage(actor, 'root', 'children', false, 2, page.nextCursor), /INVALID_INPUT/);
});

test('rejects invalid tree page limits and cursors before opening a transaction', async () => {
  let opened = 0;
  const service = new TenantRegistry({ async transaction() { opened += 1; throw new Error('must not open'); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });

  await assert.rejects(service.listTreePage(actor, 'root', 'children', false, 101), /INVALID_INPUT/);
  await assert.rejects(service.listTreePage(actor, 'root', 'children', false, 20, ''), /INVALID_INPUT/);
  await assert.rejects(service.listTreePage(actor, 'root', 'children', false, 20, 42 as unknown as string), /INVALID_INPUT/);
  for (const id of [42, {}, ' ', 'x'.repeat(201)]) {
    await assert.rejects(service.listTreePage(actor, id as never, 'children', false), /INVALID_INPUT/);
  }
  assert.equal(opened, 0);
});


test('rejects a tenant tree cursor after the tree version changes between pages', async () => {
  let treeVersion = 7;
  let pageCalls = 0;
  const rows = ['child-a', 'child-b'].map(id => ({
    ...tenant(id), effectiveActive: true, blockingAncestorId: null, depth: 1, leaf: true,
  }));
  const tx = {
    management: { async checkManagement() {}, async checkPlatform() {} },
    tenants: {
      async lockTreeShared() {},
      async getTreeVersion() { return treeVersion; },
      async get(id: string) { return tenant(id); },
      async listTreePage() { pageCalls += 1; return rows; },
    },
  } as unknown as TransactionScope;
  const uow: UnitOfWork = { async transaction(work) { return work(tx); } };
  const service = new TenantRegistry(uow, { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });

  const first = await service.listTreePage(actor, 'root', 'descendants', false, 1);
  assert.ok(first.nextCursor);
  treeVersion += 1;
  await assert.rejects(service.listTreePage(actor, 'root', 'descendants', false, 1, first.nextCursor!), /INVALID_INPUT/);
  assert.equal(pageCalls, 1, 'a stale snapshot cursor must be rejected before querying the next page');
  assert.equal((JSON.parse(decodeURIComponent(first.nextCursor!)) as { treeVersion?: number }).treeVersion, 7);
});
