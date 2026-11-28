import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { TenantMoveService } from '../../packages/tenant-core/src/application/tenant-move.js';
import type { AccessGrant, Tenant, TenantContext } from '../../packages/tenant-core/src/index.js';
import type { TransactionScope, UnitOfWork } from '../../packages/tenant-core/src/ports/index.js';

const tenant = (id: string, parentId: string | null): Tenant => ({ id, parentId, name: id, isolationMode: 'SHARED', localState: 'ACTIVE', provisioningState: 'READY', version: 1 });
const actor: TenantContext = { subjectId: 'admin', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z', selectedTenantId: 'old-root' };

test('preview binds sorted tenant, tree and grant versions in its plan hash', async () => {
  const a = tenant('a', 'old-root');
  const b = tenant('b', 'new-root');
  const moved = tenant('moved', 'a');
  const grants: AccessGrant[] = ['g2', 'g1'].map(id => ({ id, subjectId: `subject-${id}`, targetTenantId: id === 'g1' ? 'old-root' : 'b', resource: 'reports', actions: ['read'], includeDescendants: true, validFrom: '2025-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: id === 'g1' ? 3 : 2 }));
  let canonical = '';
  let ancestorQueries = 0;
  const tx = {
    tenantMoveImpacts: { load: async () => ({
      internalAncestors: [
        { tenantId: 'moved', ancestorTenantId: 'moved', depth: 0 },
        { tenantId: 'child', ancestorTenantId: 'child', depth: 0 },
        { tenantId: 'child', ancestorTenantId: 'moved', depth: 1 },
      ],
      oldExternalAncestors: ['a', 'old-root'], newExternalAncestors: ['b', 'new-root'],
      configCandidates: [
        { tenantId: 'a', nodeId: 'old-config', namespace: 'app', key: 'region', version: 3, secretConfigured: false },
        { tenantId: 'b', nodeId: 'new-config', namespace: 'app', key: 'region', version: 2, secretConfigured: false },
      ],
      administrators: [
        { grantId: 'old-admin', subjectId: 'subject-old', scopeTenantId: 'a', actions: ['tenant:manage'], version: 4 },
        { grantId: 'new-admin', subjectId: 'subject-new', scopeTenantId: 'b', actions: ['tenant:manage'], version: 2 },
      ],
    }) },
    tenants: {
      lockTree: async () => {}, getTreeVersion: async () => 9,
      getValidatedSubtree: async () => [
        { id: 'moved', parentId: 'a', relativeDepth: 0 },
        { id: 'child', parentId: 'moved', relativeDepth: 1 },
      ],
      get: async (id: string) => ({ 'moved': moved, 'b': b } as Record<string, Tenant>)[id] ?? null,
      listAncestors: async (id: string) => { ancestorQueries += 1; return id === 'moved' ? [a, tenant('old-root', null)] : id === 'child' ? [moved, a, tenant('old-root', null)] : [tenant('new-root', null)]; },
    },
    businessGrants: { listActiveDescendantGrants: async () => grants },
  } as unknown as TransactionScope;
  const uow: UnitOfWork = { transaction: async work => work(tx) };
  const authorization = { checkManagement: async () => {} };
  const service = new TenantMoveService({
    uow, authorization, hasher: { hash: async value => { canonical = value; return 'a'.repeat(64); } },
    clock: { now: () => '2026-01-01T00:00:00Z' },
    securityChanges: { async run() { throw new Error('not used in preview'); }, async resume() { throw new Error('not used in preview'); } },
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} }, nextId: () => 'unused-event-id',
  });

  const preview = await service.preview(actor, { sourceId: 'moved', newParentId: 'b' });

  assert.equal(preview.planHash, 'a'.repeat(64));
  assert.match(canonical, /"treeVersion":9/);
  assert.match(canonical, /"sourceVersion":1/);
  assert.match(canonical, /"targetVersion":1/);
  assert.match(canonical, /"grantVersions":\[\{"id":"g1","version":3\},\{"id":"g2","version":2\}\]/);
  assert.deepEqual(preview.movedTenantIds, ['child', 'moved']);
  assert.equal(ancestorQueries, 2, 'subtree planning should not query ancestors once per descendant');
  assert.equal(preview.grantDelta.added.length, 2);
  assert.equal(preview.grantDelta.removed.length, 2);
  assert.match(canonical, /"impact":/);
  assert.equal(preview.impact.configurationChanges.length, 2);
  assert.equal(preview.impact.administratorChanges.length, 2);
  assert.deepEqual(preview.impact.administratorChanges.map(item => item.direction), ['EXPANDS', 'CONTRACTS']);
});

test('preview rejects malformed tenant identifiers before opening a transaction', async () => {
  let transactionCalls = 0;
  const service = new TenantMoveService({
    uow: { transaction: async () => { transactionCalls += 1; throw new Error('must not open transaction'); } } as unknown as UnitOfWork,
    authorization: { checkManagement: async () => { throw new Error('must not authorize'); } },
    hasher: { hash: async () => 'a'.repeat(64) },
    clock: { now: () => '2026-01-01T00:00:00Z' },
    securityChanges: { async run() { throw new Error('not used'); }, async resume() { throw new Error('not used'); } },
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} }, nextId: () => 'unused',
  });
  const invalid = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'INVALID_INPUT';

  for (const command of [
    { sourceId: ' source', newParentId: 'parent' },
    { sourceId: 'source', newParentId: 'parent ' },
    { sourceId: 42, newParentId: 'parent' },
    { sourceId: 'source', newParentId: null },
  ]) {
    await assert.rejects(Reflect.apply(service.preview, service, [actor, command]), invalid);
  }
  assert.equal(transactionCalls, 0);
});

test('execute rejects a move preview when its configuration impact version changed', async () => {
  const oldParent = tenant('old-parent', null); const newParent = tenant('new-parent', null); const source = tenant('source', 'old-parent');
  let oldConfigVersion = 1;
  const tx = {
    tenants: {
      lockTree: async () => {}, getTreeVersion: async () => 1,
      get: async (id: string) => ({ 'source': source, 'new-parent': newParent } as Record<string, Tenant>)[id] ?? null,
      listAncestors: async (id: string) => id === 'source' ? [oldParent] : [],
      getValidatedSubtree: async () => [{ id: 'source', parentId: 'old-parent', relativeDepth: 0 }],
    },
    businessGrants: { listActiveDescendantGrants: async () => [] },
    tenantMoveImpacts: { load: async () => ({
      internalAncestors: [{ tenantId: 'source', ancestorTenantId: 'source', depth: 0 }],
      oldExternalAncestors: ['old-parent'], newExternalAncestors: ['new-parent'],
      configCandidates: [
        { tenantId: 'old-parent', nodeId: 'old-config', namespace: 'app', key: 'region', version: oldConfigVersion, secretConfigured: false },
        { tenantId: 'new-parent', nodeId: 'new-config', namespace: 'app', key: 'region', version: 1, secretConfigured: false },
      ], administrators: [],
    }) },
  } as unknown as TransactionScope;
  const uow: UnitOfWork = { transaction: async work => work(tx) };
  const service = new TenantMoveService({
    uow, authorization: { checkManagement: async () => {} },
    hasher: { hash: async value => createHash('sha256').update(value).digest('hex') },
    clock: { now: () => '2026-01-01T00:00:00Z' },
    securityChanges: {
      async run(_actor, target, authorize) { return authorize(tx, target) as never; },
      async resume() { throw new Error('not used'); },
    },
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} }, nextId: () => 'unused',
  });

  const plan = await service.preview(actor, { sourceId: 'source', newParentId: 'new-parent' });
  oldConfigVersion += 1;
  await assert.rejects(service.execute(actor, plan, plan.planHash),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'VERSION_CONFLICT');
});

test('execute persists the exact plan snapshot whose hash was confirmed', async () => {
  const oldParent = tenant('old-parent', null); const newParent = tenant('new-parent', null); const source = tenant('source', 'old-parent');
  const tx = {
    tenants: {
      lockTree: async () => {}, getTreeVersion: async () => 1,
      get: async (id: string) => ({ source, 'new-parent': newParent } as Record<string, Tenant>)[id] ?? null,
      listAncestors: async (id: string) => id === 'source' ? [oldParent] : [],
      getValidatedSubtree: async () => [{ id: 'source', parentId: 'old-parent', relativeDepth: 0 }],
    },
    businessGrants: { listActiveDescendantGrants: async () => [] },
    tenantMoveImpacts: { load: async () => ({
      internalAncestors: [{ tenantId: 'source', ancestorTenantId: 'source', depth: 0 }],
      oldExternalAncestors: ['old-parent'], newExternalAncestors: ['new-parent'], configCandidates: [], administrators: [],
    }) },
  } as unknown as TransactionScope;
  const uow: UnitOfWork = { transaction: async work => work(tx) };
  let holdHash = false; let enterHash!: () => void; let releaseHash!: () => void;
  const hashEntered = new Promise<void>(resolve => { enterHash = resolve; });
  const hashGate = new Promise<void>(resolve => { releaseHash = resolve; });
  let capturedNewParentId: string | undefined;
  const service = new TenantMoveService({
    uow, authorization: { checkManagement: async () => {} },
    hasher: { hash: async value => {
      if (holdHash) { enterHash(); await hashGate; }
      return createHash('sha256').update(value).digest('hex');
    } },
    clock: { now: () => '2026-01-01T00:00:00Z' },
    securityChanges: {
      async run(_actor, target) {
        if (target.kind === 'TENANT') capturedNewParentId = target.moveCommand?.newParentId;
        return { intentId: 'intent', status: 'PENDING' } as never;
      },
      async resume() { throw new Error('not used'); },
    },
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} }, nextId: () => 'unused',
  });

  const plan = await service.preview(actor, { sourceId: 'source', newParentId: 'new-parent' });
  holdHash = true;
  const execution = service.execute(actor, plan, plan.planHash);
  await hashEntered;
  Object.assign(plan, { newParentId: 'other-parent' });
  releaseHash();
  await execution;

  assert.equal(capturedNewParentId, 'new-parent');
});

test('move service rejects a configured depth above the platform maximum', () => {
  const result = () => new TenantMoveService({
    uow: { transaction: async () => { throw new Error('not used'); } } as unknown as UnitOfWork,
    authorization: { checkManagement: async () => {} }, hasher: { hash: async () => 'a'.repeat(64) },
    clock: { now: () => '2026-01-01T00:00:00Z' },
    securityChanges: { async run() { throw new Error('not used'); }, async resume() { throw new Error('not used'); } },
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} }, nextId: () => 'unused', maxDepth: 65,
  });
  assert.throws(result, /INVALID_INPUT/);
});

test('execute rejects malformed runtime plans with INVALID_INPUT before hashing or creating an intent', async () => {
  let hashCalls = 0;
  let runCalls = 0;
  const service = new TenantMoveService({
    uow: {} as UnitOfWork,
    authorization: { checkManagement: async () => {} },
    hasher: { hash: async () => { hashCalls += 1; return 'a'.repeat(64); } },
    clock: { now: () => '2026-01-01T00:00:00Z' },
    securityChanges: { async run() { runCalls += 1; throw new Error('must not run'); }, async resume() { throw new Error('not used'); } },
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} }, nextId: () => 'unused', maxGrantVersionEntries: 1, maxGrantDeltaEntries: 1,
  });
  const invalid = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'INVALID_INPUT';

  await assert.rejects(Reflect.apply(service.execute, service, [actor, null, '']), invalid);
  await assert.rejects(service.execute(actor, { planHash: 'a'.repeat(64), movedTenantIds: null } as never, 'a'.repeat(64)), invalid);
  await assert.rejects(service.execute(actor, {
    sourceId: 'source', sourceParentId: 'old', sourceVersion: 1, newParentId: 'new', targetVersion: 1, treeVersion: 1,
    evaluatedAt: '2026-01-01T00:00:00.000Z', movedTenantIds: [],
    grantVersions: [{ id: 'g1', version: 1 }, { id: 'g2', version: 1 }],
    grantDelta: { added: [], removed: [] }, closureDelta: { add: [], remove: [] }, planHash: 'a'.repeat(64),
  } as never, 'a'.repeat(64)), invalid);
  const entry = { grantId: 'g1', subjectId: 's1', resource: 'r1', action: 'read', movedTarget: 'source' };
  await assert.rejects(service.execute(actor, {
    sourceId: 'source', sourceParentId: 'old', sourceVersion: 1, newParentId: 'new', targetVersion: 1, treeVersion: 1,
    evaluatedAt: '2026-01-01T00:00:00.000Z', movedTenantIds: ['source'], grantVersions: [],
    grantDelta: { added: [entry], removed: [entry] }, closureDelta: { add: [], remove: [] },
    impact: { configurationChanges: [], administratorChanges: [] }, planHash: 'a'.repeat(64),
  }, 'a'.repeat(64)), invalid);
  assert.equal(hashCalls, 0);
  assert.equal(runCalls, 0);
});
