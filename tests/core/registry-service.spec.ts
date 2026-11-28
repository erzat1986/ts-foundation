import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { PlatformRegistryService } from '../../packages/tenant-core/src/application/registry.js';
import { TenantRegistry } from '../../packages/tenant-core/src/application/tenant-registry.js';
import type { RegistryNode } from '../../packages/tenant-core/src/model/registry.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';

const actor: TenantContext = { subjectId: 'platform-admin', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z', selectedTenantId: 'untrusted' };
function setup(beforeAuthorization?: (actor: TenantContext) => Promise<void>) {
  const nodes: RegistryNode[] = [];
  const versions = new Map<string, number>();
  const references = new Map<string, number>();
  const checks: string[] = [];
  const locks: string[] = [];
  const events: string[] = [];
  const audits: { action: string; aggregateVersion: number; actorId: string }[] = [];
  const outbox: { type: string; aggregateVersion: number }[] = [];
  const key = (category: string, id?: string) => `${category}:${id ?? ''}`;
  const version = (category: string) => versions.get(category) ?? 1;
  const uow = { async transaction<T>(work: (tx: never) => Promise<T>) {
    const tx = {
      registry: {
        async lock(category: string) { locks.push(category); events.push('lock'); },
        async getTreeVersion(category: string) { return version(category); },
        async list(category: string) { return nodes.filter(node => node.category === category); },
        async listPage(category: RegistryNode['category'], limit: number, afterId: string | null) {
          return nodes.filter(node => node.category === category && (afterId === null || node.id > afterId)).sort((a,b) => a.id.localeCompare(b.id)).slice(0, limit);
        },
        async getReferenceCount(category: string, id: string) { return references.get(key(category, id)) ?? 0; },
        async insert(node: RegistryNode, expectedTreeVersion: number) { if (version(node.category) !== expectedTreeVersion) throw new TenantError('VERSION_CONFLICT'); nodes.push(node); versions.set(node.category, expectedTreeVersion + 1); return expectedTreeVersion + 1; },
        async updateVersioned(node: RegistryNode, expectedNodeVersion: number, expectedTreeVersion: number) {
          const index = nodes.findIndex(item => item.category === node.category && item.id === node.id);
          const current = nodes[index];
          if (!current || current.version !== expectedNodeVersion || version(node.category) !== expectedTreeVersion) throw new TenantError('VERSION_CONFLICT');
          nodes[index] = node; versions.set(node.category, expectedTreeVersion + 1); return expectedTreeVersion + 1;
        },
      },
      management: { async checkPlatform(_actor: TenantContext, action: string) {
        assert.ok(Object.isFrozen(_actor), 'registry service passes an immutable actor snapshot');
        await beforeAuthorization?.(_actor);
        checks.push(action); events.push('authorize');
      } },
      async appendAudit(event: { action: string; aggregateVersion: number; actorId: string }) { audits.push(event); },
      async appendOutbox(event: { type: string; aggregateVersion: number }) { outbox.push(event); },
    };
    return work(tx as never);
  } };
  let nextId = 0;
  const service = new PlatformRegistryService(uow, () => `node-${++nextId}`, { now: () => '2026-01-01T00:00:00.000Z' });
  return { service, nodes, checks, locks, audits, outbox, references, key, events };
}

test('module tree create, update and list derive stable ancestry and use platform management permission', async () => {
  const s = setup();
  const root = await s.service.createModule(actor, { parentId: null, code: 'sales', name: 'Sales', serviceName: 'sales-api', description: null, orderKey: 'a', expectedTreeVersion: 1 });
  const child = await s.service.createModule(actor, { parentId: root.node.id, code: 'reports', name: 'Reports', serviceName: null, description: 'Reports module', orderKey: 'b', expectedTreeVersion: 2 });
  assert.deepEqual(child.path, [root.node.id, child.node.id]);
  const updated = await s.service.updateModule(actor, { id: child.node.id, parentId: null, name: 'Reports v2', expectedNodeVersion: 1, expectedTreeVersion: 3 });
  assert.equal(updated.node.name, 'Reports v2');
  const inactive = await s.service.updateModule(actor, { id: child.node.id, state: 'INACTIVE', expectedNodeVersion: 2, expectedTreeVersion: 4 });
  assert.equal(inactive.node.state, 'INACTIVE');
  assert.deepEqual(s.checks, ['module:manage', 'module:manage', 'module:manage', 'module:manage']);
  assert.equal(s.audits.length, 4);
  assert.deepEqual(s.outbox.map(event => event.aggregateVersion), [2, 3, 4, 5]);
});

test('registry create retains the entry actor when its caller mutates context during authorization', async () => {
  let continueAuthorization!: () => void;
  const authorization = new Promise<void>(resolve => { continueAuthorization = resolve; });
  const s = setup(async () => authorization);
  const mutableActor = { ...actor };
  const pending = s.service.createModule(mutableActor, { parentId: null, code: 'stable', name: 'Stable',
    serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
  mutableActor.subjectId = 'changed-during-await';
  continueAuthorization();
  await pending;
  assert.equal(s.audits[0]?.actorId, actor.subjectId);
});

test('platform registry API pages use bounded id keysets and platform management authorization', async () => {
  const s = setup();
  const created = [];
  for (const id of ['module-c', 'module-a', 'module-b']) {
    created.push(await s.service.createModule(actor, { parentId: null, code: id, name: id, serviceName: null, description: null, orderKey: id, expectedTreeVersion: s.nodes.filter(node => node.category === 'MODULE').length + 1 }));
  }
  const orderedIds = created.map(entry => entry.node.id).sort();
  const first = await s.service.listPage(actor, 'MODULE', 2);
  assert.deepEqual(first.items.map(node => node.id), orderedIds.slice(0, 2));
  assert.equal(first.nextCursor, orderedIds[1]);
  const second = await s.service.listPage(actor, 'MODULE', 2, first.nextCursor ?? undefined);
  assert.deepEqual(second.items.map(node => node.id), orderedIds.slice(2));
  assert.equal(second.nextCursor, null);
  assert.deepEqual(s.checks.slice(-2), ['module:manage', 'module:manage']);
  await assert.rejects(s.service.listPage(actor, 'MODULE', 101), /INVALID_INPUT/);
  await assert.rejects(s.service.listPage(actor, 'MODULE', 2, ' '), /INVALID_INPUT/);
});

test('platform registry paging fails closed when the adapter cannot guarantee complete keyset pages', async () => {
  let fullListCalls = 0;
  const service = new PlatformRegistryService({ async transaction<T>(work: (tx: never) => Promise<T>) {
    return work({
      management: { async checkPlatform() {} },
      registry: {
        async lock() {},
        async getTreeVersion() { return 1; },
        async list() { fullListCalls += 1; return []; },
      },
    } as never);
  } }, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' });

  await assert.rejects(service.listPage(actor, 'MODULE', 20), (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal(fullListCalls, 0);
});

test('tenant creation rejects malformed commands before reading fields or opening a transaction', async () => {
  let opened = 0;
  const service = new TenantRegistry({ async transaction() { opened++; throw new Error('must not open'); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });
  await assert.rejects(service.createTenant(actor, undefined as never), /INVALID_INPUT/);
  await assert.rejects(service.createTenant(actor, { name: 42 } as never), /INVALID_INPUT/);
  for (const command of [
    { name: 'Root', isolationMode: 'SHARED' },
    { name: 'Child', parentId: 42, isolationMode: 'SHARED' },
    { name: 'Child', parentId: ' ', isolationMode: 'SHARED' },
  ]) {
    await assert.rejects(service.createTenant(actor, command as never),
      error => error instanceof TenantError && error.code === 'INVALID_INPUT');
  }
  assert.equal(opened, 0);
});

test('tenant creation keeps the authorized parent when the caller mutates the command during authorization', async () => {
  let continueAuthorization!: () => void;
  const authorization = new Promise<void>(resolve => { continueAuthorization = resolve; });
  const authorizedParents: string[] = [];
  let insertedParent: string | null | undefined;
  const parent = (id: string) => ({ id, parentId: null, name: id, isolationMode: 'SHARED',
    localState: 'ACTIVE', provisioningState: 'READY', version: 1 });
  const uow = { async transaction<T>(work: (tx: never) => Promise<T>) {
    return work({
      tenants: {
        async lockTree() {},
        async get(id: string) { return parent(id); },
        async listAncestors() { return []; },
        async insert(tenant: { parentId: string | null }) { insertedParent = tenant.parentId; },
        async insertClosure() {},
        async getReadView(id: string) { return { id }; },
      },
      management: {
        async checkManagement(_actor: TenantContext, id: string) {
          authorizedParents.push(id);
          await authorization;
        },
        async checkPlatform() {},
      },
      async appendAudit() {},
      async appendOutbox() {},
    } as never);
  } };
  const service = new TenantRegistry(uow, { async checkManagement() {}, async checkPlatform() {} },
    () => 'tenant-new', { now: () => '2026-11-20T00:00:00.000Z' });
  const command = { name: 'Child', parentId: 'parent-a' as string | null, isolationMode: 'SHARED' as const };
  const pending = service.createTenant(actor, command);
  command.parentId = 'parent-b';
  continueAuthorization();
  await pending;
  assert.deepEqual(authorizedParents, ['parent-a']);
  assert.equal(insertedParent, 'parent-a');
});

test('tenant creation keeps the entry actor when the caller mutates context during the tree lock', async () => {
  let continueLock!: () => void;
  let lockStarted!: () => void;
  const lock = new Promise<void>(resolve => { continueLock = resolve; });
  const started = new Promise<void>(resolve => { lockStarted = resolve; });
  const seenActors: string[] = [];
  const auditedActors: string[] = [];
  const uow = { async transaction<T>(work: (tx: never) => Promise<T>) {
    return work({
      tenants: {
        async lockTree() { lockStarted(); await lock; },
        async insert() {}, async insertClosure() {}, async getReadView(id: string) { return { id }; },
      },
      management: {
        async checkPlatform(gotActor: TenantContext) { seenActors.push(gotActor.subjectId); },
        async checkManagement() {},
      },
      async appendAudit(event: { actorId: string }) { auditedActors.push(event.actorId); },
      async appendOutbox() {},
    } as never);
  } };
  const service = new TenantRegistry(uow, { async checkManagement() {}, async checkPlatform() {} },
    () => 'tenant-snapshot', { now: () => '2026-11-20T00:00:00.000Z' });
  const mutableActor = { ...actor };
  const pending = service.createTenant(mutableActor, { name: 'Root', parentId: null, isolationMode: 'SHARED' });
  await started;
  mutableActor.subjectId = 'changed-during-lock';
  continueLock();
  await pending;
  assert.deepEqual(seenActors, [actor.subjectId]);
  assert.deepEqual(auditedActors, [actor.subjectId]);
});

test('tenant read rejects malformed ids before opening a transaction', async () => {
  let opened = 0;
  const service = new TenantRegistry({ async transaction() { opened++; throw new Error('must not open'); } },
    { async checkManagement() {}, async checkPlatform() {} }, () => 'unused', { now: () => '2026-11-20T00:00:00.000Z' });
  for (const id of [42, {}, ' ', 'x'.repeat(201)]) {
    await assert.rejects(service.getTenant(actor, id as never), /INVALID_INPUT/);
  }
  assert.equal(opened, 0);
});

test('create returns its own node even when a later sibling sorts after it', async () => {
  const s = setup();
  const root = await s.service.createModule(actor, { parentId: null, code: 'root', name: 'Root', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
  await s.service.createModule(actor, { parentId: root.node.id, code: 'later', name: 'Later', serviceName: null, description: null, orderKey: 'z', expectedTreeVersion: 2 });
  const created = await s.service.createModule(actor, { parentId: root.node.id, code: 'middle', name: 'Middle', serviceName: null, description: null, orderKey: 'm', expectedTreeVersion: 3 });
  assert.equal(created.node.name, 'Middle');
  assert.equal(created.node.category === 'MODULE' ? created.node.code : null, 'middle');
});

test('datasource pool policies are normalized snapshots on create and update', async () => {
  const s = setup();
  const group = await s.service.createDatasourceGroup(actor, { parentId: null, name: 'Data', orderKey: 'a', description: null, expectedTreeVersion: 1 });
  const createPolicy = Object.assign(Object.create({ inheritedOption: true }), { maxPoolSize: 10, minIdle: 2 });
  const source = await s.service.createDatasourceSource(actor, { parentId: group.node.id, name: 'Orders DB', adapterType: 'postgres',
    poolPolicy: createPolicy, description: null, orderKey: 'a', expectedTreeVersion: 2 });
  const createdStored = s.nodes.find(node => node.id === source.node.id);
  assert.equal(Object.getPrototypeOf(createdStored?.category === 'DATASOURCE' && createdStored.nodeType === 'SOURCE' ? createdStored.poolPolicy : undefined), Object.prototype);
  createPolicy.maxPoolSize = 900;
  assert.equal(createdStored?.category === 'DATASOURCE' && createdStored.nodeType === 'SOURCE' ? createdStored.poolPolicy?.maxPoolSize : undefined, 10);

  const updatePolicy = Object.assign(Object.create({ inheritedOption: true }), { maxPoolSize: 20, minIdle: 3 });
  await s.service.updateDatasource(actor, { id: source.node.id, poolPolicy: updatePolicy, expectedNodeVersion: 1, expectedTreeVersion: 3 });
  const updatedStored = s.nodes.find(node => node.id === source.node.id);
  assert.equal(Object.getPrototypeOf(updatedStored?.category === 'DATASOURCE' && updatedStored.nodeType === 'SOURCE' ? updatedStored.poolPolicy : undefined), Object.prototype);
  updatePolicy.maxPoolSize = 800;
  assert.equal(updatedStored?.category === 'DATASOURCE' && updatedStored.nodeType === 'SOURCE' ? updatedStored.poolPolicy?.maxPoolSize : undefined, 20);
});

test('secret-backed datasource creation also stores a detached normalized pool policy', async () => {
  const nodes: RegistryNode[] = [];
  let treeVersion = 1;
  const service = new PlatformRegistryService({ async transaction<T>(work: (tx: never) => Promise<T>) {
    const tx = {
      management: { async checkPlatform() {} },
      registry: {
        async lock() {}, async getTreeVersion() { return treeVersion; }, async list() { return [...nodes]; },
        async insert(node: RegistryNode, expectedTreeVersion: number) {
          if (expectedTreeVersion !== treeVersion) throw new TenantError('VERSION_CONFLICT');
          nodes.push(node); treeVersion += 1; return treeVersion;
        },
      },
      secretBindings: {
        async getOwnerVersion() { return 1; },
        async set(owner: { readonly id: string }, _reference: unknown, ownerVersion: number) {
          const index = nodes.findIndex(node => node.id === owner.id);
          const node = nodes[index];
          if (!node || node.category !== 'DATASOURCE' || node.nodeType !== 'SOURCE') throw new TenantError('NOT_FOUND');
          nodes[index] = { ...node, version: ownerVersion + 1, secretConfigured: true };
          treeVersion += 1;
          return ownerVersion + 1;
        },
      },
      async appendAudit() {}, async appendOutbox() {},
    };
    return work(tx as never);
  } }, () => 'secret-source', { now: () => '2026-01-01T00:00:00.000Z' });
  const policy = Object.assign(Object.create({ inheritedOption: true }), { maxPoolSize: 12, minIdle: 2 });
  const created = await service.createDatasourceSourceWithSecretRef(actor, { parentId: null, name: 'Orders DB', adapterType: 'postgres',
    poolPolicy: policy, description: null, orderKey: 'a', expectedTreeVersion: 1 }, 'opaque-ref' as never);
  const stored = nodes.find(node => node.id === created.node.id);
  assert.equal(Object.getPrototypeOf(stored?.category === 'DATASOURCE' && stored.nodeType === 'SOURCE' ? stored.poolPolicy : undefined), Object.prototype);
  policy.maxPoolSize = 900;
  assert.equal(stored?.category === 'DATASOURCE' && stored.nodeType === 'SOURCE' ? stored.poolPolicy?.maxPoolSize : undefined, 12);
});

test('resource listing remains a display tree and exposes no business authorization operation', async () => {
  const s = setup();
  const menu = await s.service.createResource(actor, { parentId: null, clientType: 'web', resType: 'menu', name: 'Orders', pagePath: '/orders', icon: 'box', glyph: null, description: null, orderKey: '10', expectedTreeVersion: 1 });
  const child = await s.service.createResource(actor, { parentId: menu.node.id, clientType: 'web', resType: 'function', name: 'Export', pagePath: null, icon: null, glyph: 'download', description: null, orderKey: '20', expectedTreeVersion: 2 });
  assert.equal(child.isLeaf, true);
  assert.equal('checkBusiness' in s.service, false);
  assert.deepEqual(s.checks, ['resource:manage', 'resource:manage']);
});

test('reparenting a subtree returns the changed node entry, not the last descendant', async () => {
  const s = setup();
  const root = await s.service.createModule(actor, { parentId: null, code: 'root', name: 'Root', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
  const child = await s.service.createModule(actor, { parentId: root.node.id, code: 'child', name: 'Child', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 2 });
  const leaf = await s.service.createModule(actor, { parentId: child.node.id, code: 'leaf', name: 'Leaf', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 3 });
  const moved = await s.service.updateModule(actor, { id: child.node.id, parentId: null, expectedNodeVersion: 1, expectedTreeVersion: 4 });
  assert.equal(moved.node.id, child.node.id);
  assert.deepEqual(moved.path, [child.node.id]);
  assert.equal(s.nodes.find(node => node.id === leaf.node.id)?.parentId, child.node.id);
});

test('datasource groups carry no connection details and source views expose only secretConfigured', async () => {
  const s = setup();
  const group = await s.service.createDatasourceGroup(actor, { parentId: null, name: 'Production', description: null, orderKey: 'a', expectedTreeVersion: 1 });
  const source = await s.service.createDatasourceSource(actor, { parentId: group.node.id, name: 'Orders DB', adapterType: 'postgres', poolPolicy: { maxPoolSize: 10, minIdle: 1 }, description: 'orders', orderKey: 'a', expectedTreeVersion: 2 });
  assert.equal(source.node.category, 'DATASOURCE');
  assert.equal(source.node.nodeType, 'SOURCE');
  if (source.node.nodeType === 'SOURCE') assert.equal(source.node.secretConfigured, false);
  assert.equal(JSON.stringify(source).includes('secretRef'), false);
  assert.deepEqual(s.checks, ['datasource:manage', 'datasource:manage']);
});

test('move cycles, stale node/tree versions, child deletion and bound-node deletion all fail without events', async () => {
  const s = setup();
  const root = await s.service.createModule(actor, { parentId: null, code: 'root', name: 'Root', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
  const child = await s.service.createModule(actor, { parentId: root.node.id, code: 'child', name: 'Child', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 2 });
  await assert.rejects(s.service.updateModule(actor, { id: root.node.id, parentId: child.node.id, expectedNodeVersion: 1, expectedTreeVersion: 3 }), /INVALID_TREE/);
  await assert.rejects(s.service.updateModule(actor, { id: child.node.id, name: 'stale', expectedNodeVersion: 1, expectedTreeVersion: 1 }), /VERSION_CONFLICT/);
  await assert.rejects(s.service.deleteModule(actor, { id: root.node.id, expectedNodeVersion: 1, expectedTreeVersion: 3 }), /INVALID_TREE/);
  s.references.set(s.key('MODULE', child.node.id), 1);
  await assert.rejects(s.service.deleteModule(actor, { id: child.node.id, expectedNodeVersion: 1, expectedTreeVersion: 3 }), /INVALID_TREE/);
  assert.equal(s.audits.length, 2);
});

test('permission failures and malformed runtime inputs create no registry events', async () => {
  const s = setup();
  const denied = new PlatformRegistryService({ async transaction<T>(work: (tx: never) => Promise<T>) {
    return work({ registry: { async lock() {}, async getTreeVersion() { return 1; }, async list() { return []; }, async getReferenceCount() { return 0; }, async insert() { return 1; }, async updateVersioned() { return 1; } }, management: { async checkPlatform() { throw new TenantError('FORBIDDEN'); } } } as never);
  } }, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' });
  await assert.rejects(denied.createModule(actor, { parentId: null, code: 'x', name: 'X', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 }), /FORBIDDEN/);
  await assert.rejects(Reflect.apply(s.service.createModule, s.service, [actor, { parentId: null, code: 'x', name: 'X', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1, treePath: 'forged' }]), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.equal(s.nodes.length, 0);
  assert.equal(s.audits.length, 0);
});

test('list locks its category before reading version and tree rows', async () => {
  const s = setup();
  const root = await s.service.createModule(actor, { parentId: null, code: 'root', name: 'Root', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
  const before = s.locks.length;
  await s.service.list(actor, 'MODULE', root.node.id);
  assert.deepEqual(s.locks.slice(before), ['MODULE']);
});

test('nodes with active external references cannot be deactivated', async () => {
  const s = setup();
  const node = await s.service.createModule(actor, { parentId: null, code: 'referenced', name: 'Referenced', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
  s.references.set(s.key('MODULE', node.node.id), 1);
  await assert.rejects(s.service.updateModule(actor, { id: node.node.id, state: 'INACTIVE', expectedNodeVersion: 1, expectedTreeVersion: 2 }), /INVALID_TREE/);
  assert.equal(s.nodes[0]!.state, 'ACTIVE');
  assert.equal(s.audits.length, 1);
});

test('update rejects unauthorized callers before taking the category lock', async () => {
  const s = setup();
  const node = await s.service.createModule(actor, { parentId: null, code: 'ordered', name: 'Ordered', serviceName: null, description: null, orderKey: 'a', expectedTreeVersion: 1 });
  s.events.length = 0;
  await s.service.updateModule(actor, { id: node.node.id, name: 'Updated', expectedNodeVersion: 1, expectedTreeVersion: 2 });
  assert.deepEqual(s.events, ['authorize', 'lock']);
});

test('update fails closed when a repository returns an ID from another category', async () => {
  const wrongCategory = { category: 'RESOURCE', id: 'shared-id', parentId: null, clientType: 'web', resType: 'menu', pagePath: null,
    icon: null, glyph: null, name: 'wrong tree', orderKey: 'a', state: 'ACTIVE', version: 1, description: null } as RegistryNode;
  let updates = 0;
  const service = new PlatformRegistryService({ async transaction<T>(work: (tx: never) => Promise<T>) {
    return work({ management: { async checkPlatform() {} }, registry: {
      async lock() {}, async getTreeVersion() { return 1; }, async list() { return [wrongCategory]; }, async getReferenceCount() { return 0; },
      async insert() { throw new Error('unexpected insert'); }, async updateVersioned() { updates += 1; return 2; },
    } } as never);
  } }, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' });
  await assert.rejects(service.updateModule(actor, { id: 'shared-id', name: 'changed', expectedNodeVersion: 1, expectedTreeVersion: 1 }), /NOT_FOUND/);
  assert.equal(updates, 0);
});
