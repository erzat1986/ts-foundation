import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { ConfigNodeService } from '../../packages/tenant-core/src/application/config-node.js';
import type { ConfigNode, ConfigScope, ConfigValueNode } from '../../packages/tenant-core/src/model/config-node.js';
import type { ConfigValue } from '../../packages/tenant-core/src/model/config.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { RequestIdempotencyKey } from '../../packages/tenant-core/src/ports/idempotency.js';

const actor: TenantContext = { subjectId: 'admin', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z', selectedTenantId: 'untrusted-selection' };
function setup() {
  const nodes: ConfigNode[] = [];
  const scopeVersions = new Map<string, number>();
  const scopeKey = (scope: ConfigScope) => JSON.stringify(scope);
  const getVersion = (scope: ConfigScope) => scopeVersions.get(scopeKey(scope)) ?? 1;
  const audit: unknown[] = [];
  const outbox: unknown[] = [];
  const configNodeChanges: unknown[] = [];
  const checks: string[] = [];
  const idempotencyCalls: RequestIdempotencyKey[] = [];
  const idempotencyRows = new Map<string, { inputHash: string; ownerToken: string; status: 'PENDING' | 'COMPLETE'; resultRef?: string }>();
  let idempotencySequence = 0;
  const uow = { async transaction<T>(work: (tx: never) => Promise<T>) {
    const tx = {
      configNodes: {
        async lockScope() {}, async getScopeVersion(scope: ConfigScope) { return getVersion(scope); },
        async list(scope: ConfigScope) { return nodes.filter(node => JSON.stringify(node.scope) === JSON.stringify(scope)); },
        async listSubtree(scope: ConfigScope, groupId: string, maxNodes: number) {
          const scoped = nodes.filter(node => JSON.stringify(node.scope) === JSON.stringify(scope));
          const byId = new Map(scoped.map(node => [node.id, node]));
          const root = byId.get(groupId);
          if (!root) return [];
          const ancestors: ConfigNode[] = [];
          const seenAncestors = new Set([root.id]);
          let parentId = root.parentId;
          while (parentId) {
            const parent = byId.get(parentId);
            if (!parent || seenAncestors.has(parent.id)) break;
            seenAncestors.add(parent.id); ancestors.unshift(parent); parentId = parent.parentId;
          }
          const descendants: ConfigNode[] = [root];
          const seen = new Set([root.id]);
          for (let changed = true; changed;) {
            changed = false;
            for (const node of scoped) if (node.parentId && seen.has(node.parentId) && !seen.has(node.id)) {
              seen.add(node.id); descendants.push(node); changed = true;
            }
          }
          if (descendants.length > maxNodes) throw new TenantError('TREE_LIMIT_EXCEEDED');
          return [...ancestors, ...descendants];
        },
        async insert(node: ConfigNode, expected: number) {
          const version = getVersion(node.scope);
          if (version !== expected) throw new TenantError('VERSION_CONFLICT');
          nodes.push(node); scopeVersions.set(scopeKey(node.scope), version + 1); return version + 1;
        },
        async updateValue(scope: ConfigScope, id: string, setting: ConfigValueNode['setting'] | null, expectedNodeVersion: number, expectedScopeVersion: number) {
          const version = getVersion(scope);
          const index = nodes.findIndex(node => node.id === id && JSON.stringify(node.scope) === JSON.stringify(scope));
          const current = nodes[index];
          if (version !== expectedScopeVersion || !current || current.type !== 'VALUE' || current.version !== expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
          if (setting === null) nodes.splice(index, 1);
          else {
            const { secretConfigured: _secretConfigured, ...plain } = current;
            void _secretConfigured;
            nodes[index] = { ...plain, setting, version: current.version + 1 };
          }
          scopeVersions.set(scopeKey(scope), version + 1);
          return { node: setting === null ? null : nodes[index], scopeVersion: version + 1 };
        },
        async updateNode(scope: ConfigScope, id: string, change: { readonly parentId?: string | null; readonly name?: string; readonly orderKey?: string; readonly namespace?: string; readonly key?: string; readonly setting?: ConfigValue }, expectedNodeVersion: number, expectedScopeVersion: number) {
          configNodeChanges.push(change);
          const version = getVersion(scope);
          const index = nodes.findIndex(node => node.id === id && JSON.stringify(node.scope) === JSON.stringify(scope));
          const current = nodes[index];
          if (version !== expectedScopeVersion || !current || current.version !== expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
          const updated = { ...current, ...change, version: current.version + 1 } as ConfigNode;
          nodes[index] = updated;
          scopeVersions.set(scopeKey(scope), version + 1);
          return { node: updated, scopeVersion: version + 1 };
        },
        async updateGroup(scope: ConfigScope, id: string, change: { readonly name?: string; readonly orderKey?: string; readonly state?: 'ACTIVE' | 'INACTIVE' | 'DELETED' }, expectedNodeVersion: number, expectedScopeVersion: number) {
          const version = getVersion(scope);
          const index = nodes.findIndex(node => node.id === id && JSON.stringify(node.scope) === JSON.stringify(scope));
          const current = nodes[index];
          if (version !== expectedScopeVersion || !current || current.type !== 'GROUP' || current.version !== expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
          nodes[index] = { ...current, ...change, version: current.version + 1 };
          scopeVersions.set(scopeKey(scope), version + 1);
          return { node: nodes[index] as Extract<ConfigNode, { type: 'GROUP' }>, scopeVersion: version + 1 };
        },
      },
      configNodeQueries: {
        async listPage(scope: ConfigScope, limit: number, afterId: string | null) {
          return nodes.filter(node => JSON.stringify(node.scope) === JSON.stringify(scope))
            .filter(node => afterId === null || node.id > afterId)
            .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
            .slice(0, limit);
        },
      },
      secretBindings: {
        async getOwnerVersion(owner: { readonly id: string }) {
          const node = nodes.find(candidate => candidate.id === owner.id);
          if (!node || node.type !== 'VALUE') throw new TenantError('NOT_FOUND');
          return node.version;
        },
        async set(owner: { readonly id: string }, _secretRef: string, expectedOwnerVersion: number) {
          const index = nodes.findIndex(candidate => candidate.id === owner.id);
          const current = nodes[index];
          if (!current || current.type !== 'VALUE' || current.version !== expectedOwnerVersion) throw new TenantError('VERSION_CONFLICT');
          const updated = { ...current, setting: { mode: 'SET' as const, value: null }, version: current.version + 1, secretConfigured: true as const };
          nodes[index] = updated;
          const key = scopeKey(current.scope);
          scopeVersions.set(key, getVersion(current.scope) + 1);
          return updated.version;
        },
        async delete(owner: { readonly id: string }, expectedOwnerVersion: number) {
          const index = nodes.findIndex(candidate => candidate.id === owner.id);
          const current = nodes[index];
          if (!current || current.type !== 'VALUE' || current.version !== expectedOwnerVersion || !current.secretConfigured) throw new TenantError('VERSION_CONFLICT');
          const { secretConfigured: _removed, ...plain } = current;
          void _removed;
          const updated = { ...plain, version: current.version + 1 };
          nodes[index] = updated;
          const key = scopeKey(current.scope);
          scopeVersions.set(key, getVersion(current.scope) + 1);
          return updated.version;
        },
      },
      idempotency: {
        async claimIdempotency(key: RequestIdempotencyKey, inputHash: string) {
          idempotencyCalls.push(key);
          const storageKey = JSON.stringify(key);
          const current = idempotencyRows.get(storageKey);
          if (current && current.inputHash !== inputHash) throw new TenantError('IDEMPOTENCY_CONFLICT');
          if (current?.status === 'COMPLETE') return { status: 'COMPLETE' as const, resultRef: current.resultRef! };
          if (current) return { status: 'IN_PROGRESS' as const };
          const ownerToken = `owner-${++idempotencySequence}`;
          idempotencyRows.set(storageKey, { inputHash, ownerToken, status: 'PENDING' });
          return { status: 'CLAIMED' as const, ownerToken };
        },
        async completeIdempotency(key: RequestIdempotencyKey, inputHash: string, ownerToken: string, resultRef: string) {
          const storageKey = JSON.stringify(key);
          const current = idempotencyRows.get(storageKey);
          if (!current || current.inputHash !== inputHash || current.ownerToken !== ownerToken || current.status !== 'PENDING') {
            throw new TenantError('IDEMPOTENCY_CONFLICT');
          }
          idempotencyRows.set(storageKey, { ...current, status: 'COMPLETE', resultRef });
        },
      },
      async appendAudit(entry: unknown) { audit.push(entry); }, async appendOutbox(entry: unknown) { outbox.push(entry); },
    };
    return work(tx as never);
  } };
  const authorization = {
    async checkManagement(_actor: TenantContext, target: string, action: string) { checks.push(`${target}:${action}`); },
    async checkPlatform(_actor: TenantContext, action: string) { checks.push(`platform:${action}`); },
  };
  let id = 0;
  const service = new ConfigNodeService(uow, authorization, () => `node-${++id}`, { now: () => '2026-01-01T00:00:00.000Z' });
  return { service, nodes, audit, outbox, checks, configNodeChanges, idempotencyCalls };
}

test('create group authorizes explicit tenant scope, checks scope version, and writes audit/outbox', async () => {
  const state = setup();
  const result = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: ' UI ', orderKey: '10', expectedScopeVersion: 1 });
  assert.equal(result.name, 'UI');
  assert.deepEqual(state.checks, ['t1:config:manage']);
  assert.equal(state.audit.length, 1);
  assert.equal(state.outbox.length, 1);
  assert.equal((state.outbox[0] as { type: string }).type, 'config.node.created');
});

test('new nodes start their own version sequence at one regardless of scope version', async () => {
  const state = setup();
  const root = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const first = await state.service.createGroup(actor, { scope: root.scope, parentId: root.id, name: 'first', orderKey: 'a', expectedScopeVersion: 2 });
  const second = await state.service.createGroup(actor, { scope: root.scope, parentId: root.id, name: 'second', orderKey: 'b', expectedScopeVersion: 3 });
  assert.equal(first.version, 1);
  assert.equal(second.version, 1);
});

test('create value preserves SET empty values and authorizes platform operations explicitly', async () => {
  const state = setup();
  await state.service.createGroup(actor, { scope: { type: 'PLATFORM' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const result = await state.service.createValue(actor, { scope: { type: 'PLATFORM' }, parentId: 'node-1', name: 'Color', orderKey: 'a', namespace: 'ui', key: 'color', setting: { mode: 'SET', value: '' }, expectedScopeVersion: 2 });
  assert.deepEqual(result.setting, { mode: 'SET', value: '' });
  assert.deepEqual(state.checks, ['platform:config:manage', 'platform:config:manage']);
});

test('create rejects non-group/cross-scope parents and stale scope versions without events', async () => {
  const state = setup();
  const root = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  await assert.rejects(state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: root.id, name: 'child', orderKey: 'a', expectedScopeVersion: 1 }), /VERSION_CONFLICT/);
  await assert.rejects(state.service.createValue(actor, { scope: { type: 'TENANT', tenantId: 't2' }, parentId: root.id, name: 'bad', orderKey: 'a', namespace: 'ui', key: 'x', setting: { mode: 'CLEAR' }, expectedScopeVersion: 1 }), /INVALID_TREE/);
  assert.equal(state.nodes.length, 1);
  assert.equal(state.audit.length, 1);
  assert.equal(state.outbox.length, 1);
});

test('group reads are authorized and return exact ordered descendants', async () => {
  const state = setup();
  const root = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: root.id, name: 'g10', orderKey: 'b', expectedScopeVersion: 2 });
  const child = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: root.id, name: 'g1', orderKey: 'a', expectedScopeVersion: 3 });
  await state.service.createValue(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: child.id, name: 'v', orderKey: 'a', namespace: 'ui', key: 'color', setting: { mode: 'CLEAR' }, expectedScopeVersion: 4 });
  assert.deepEqual((await state.service.listConfigGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, groupId: child.id })).map(node => node.id), [child.id, 'node-7']);
  assert.equal(state.checks.at(-1), 't1:config:read');
});

test('SET, CLEAR and UNSET remain distinct; UNSET removes the scope override', async () => {
  const state = setup();
  const group = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const value = await state.service.createValue(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: group.id, name: 'Color', orderKey: 'a', namespace: 'ui', key: 'color', setting: { mode: 'SET', value: '' }, expectedScopeVersion: 2 });
  const set = await state.service.setValue(actor, { scope: value.scope, nodeId: value.id, setting: { mode: 'SET', value: false }, expectedNodeVersion: value.version, expectedScopeVersion: 3 });
  assert.deepEqual(set?.setting, { mode: 'SET', value: false });
  const cleared = await state.service.clearValue(actor, { scope: value.scope, nodeId: value.id, expectedNodeVersion: 2, expectedScopeVersion: 4 });
  assert.deepEqual(cleared?.setting, { mode: 'CLEAR' });
  const unset = await state.service.unsetValue(actor, { scope: value.scope, nodeId: value.id, expectedNodeVersion: 3, expectedScopeVersion: 5 });
  assert.equal(unset, null);
  assert.equal(state.nodes.some(node => node.id === value.id), false);
  assert.deepEqual(state.audit.map(entry => (entry as { action: string }).action), [
    'config.node.create', 'config.node.create', 'config.value.set', 'config.value.clear', 'config.value.unset',
  ]);
});

test('clear and unset reject runtime nullish commands with INVALID_INPUT', async () => {
  const state = setup();
  const invalid = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';

  await assert.rejects(Reflect.apply(state.service.listConfigGroup, state.service, [actor, null]), invalid);
  await assert.rejects(Reflect.apply(state.service.listConfigGroup, state.service, [{ subjectId: '' }, { scope: { type: 'PLATFORM' }, groupId: 'root' }]), invalid);
  await assert.rejects(Reflect.apply(state.service.clearValue, state.service, [actor, null]), invalid);
  await assert.rejects(Reflect.apply(state.service.unsetValue, state.service, [actor, null]), invalid);
  await assert.rejects(Reflect.apply(state.service.clearValue, state.service, [actor, undefined]), invalid);
  await assert.rejects(Reflect.apply(state.service.unsetValue, state.service, [actor, undefined]), invalid);
});

test('setValue rejects CLEAR so audit action and outbox event cannot disagree', async () => {
  const state = setup();
  const group = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const value = await state.service.createValue(actor, { scope: group.scope, parentId: group.id, name: 'Color', orderKey: 'a', namespace: 'ui', key: 'color', setting: { mode: 'SET', value: 'blue' }, expectedScopeVersion: 2 });
  const invalid = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';

  await assert.rejects(state.service.setValue(actor, { scope: value.scope, nodeId: value.id, expectedNodeVersion: value.version, expectedScopeVersion: 3, setting: { mode: 'CLEAR' } }), invalid);
  assert.equal(state.audit.length, 2);
  assert.equal(state.outbox.length, 2);
});

test('group metadata updates are versioned and a non-empty group cannot be deleted', async () => {
  const state = setup();
  const root = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const child = await state.service.createGroup(actor, { scope: root.scope, parentId: root.id, name: 'child', orderKey: 'b', expectedScopeVersion: 2 });
  const updated = await state.service.updateGroup(actor, { scope: root.scope, groupId: root.id, name: 'renamed', orderKey: 'z', expectedNodeVersion: root.version, expectedScopeVersion: 3 });
  assert.equal(updated.name, 'renamed');
  assert.equal(updated.orderKey, 'z');
  await assert.rejects(state.service.deleteGroup(actor, { scope: root.scope, groupId: root.id, expectedNodeVersion: updated.version, expectedScopeVersion: 4 }), /INVALID_TREE/);
  const deletedChild = await state.service.deleteGroup(actor, { scope: root.scope, groupId: child.id, expectedNodeVersion: child.version, expectedScopeVersion: 4 });
  assert.equal(deletedChild.state, 'DELETED');
  assert.deepEqual((await state.service.listConfigGroup(actor, { scope: root.scope, groupId: root.id })).map(node => node.id), [root.id]);
  const deletedRoot = await state.service.deleteGroup(actor, { scope: root.scope, groupId: root.id, expectedNodeVersion: updated.version, expectedScopeVersion: 5 });
  assert.equal(deletedRoot.state, 'DELETED');
  await assert.rejects(state.service.listConfigGroup(actor, { scope: root.scope, groupId: root.id }), /NOT_FOUND/);
  assert.equal(state.audit.length, 5);
});

test('clearValue and unsetValue reject null runtime commands with INVALID_INPUT', async () => {
  const service = setup().service;
  const invalid = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';
  await assert.rejects(Reflect.apply(service.clearValue, service, [actor, null]), invalid);
  await assert.rejects(Reflect.apply(service.unsetValue, service, [actor, undefined]), invalid);
});

test('setValue rejects null runtime commands with INVALID_INPUT before reading setting', async () => {
  const service = setup().service;
  const invalid = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';
  await assert.rejects(Reflect.apply(service.setValue, service, [actor, null]), invalid);
});

test('VALUE nodes must be children of a GROUP', async () => {
  const state = setup();
  await assert.rejects(state.service.createValue(actor, {
    scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'orphan', orderKey: 'a',
    namespace: 'ui', key: 'orphan', setting: { mode: 'SET', value: true }, expectedScopeVersion: 1,
  }), /INVALID_TREE/);
  assert.equal(state.nodes.length, 0);
});

test('secretRef is bound atomically, never returned, and removed when replaced with ordinary config', async () => {
  const state = setup();
  const group = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const secret = await state.service.createValueWithSecretRef(actor, {
    scope: group.scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'auth', key: 'token', expectedScopeVersion: 2,
  }, 'secret://vault/config-token' as never, { requestId: 'config-secret-request' });
  assert.equal(secret.secretConfigured, true);
  assert.equal(secret.version, 2);
  assert.equal(JSON.stringify(secret).includes('secret://vault/config-token'), false);
  assert.equal(state.audit.at(-1) && (state.audit.at(-1) as { aggregateVersion: number }).aggregateVersion, 4);
  assert.equal((state.audit.at(-1) as { requestId: string }).requestId, 'config-secret-request');
  assert.equal(JSON.stringify([...state.audit, ...state.outbox]).includes('secret://vault/config-token'), false);

  const replaced = await state.service.setValue(actor, {
    scope: secret.scope, nodeId: secret.id, setting: { mode: 'SET', value: 'ordinary' }, expectedNodeVersion: secret.version, expectedScopeVersion: 4,
  });
  assert.equal(replaced.secretConfigured, undefined);
  assert.deepEqual(replaced.setting, { mode: 'SET', value: 'ordinary' });
  assert.equal(replaced.version, 4);
});

test('config list page is bounded, stable by ID, authorized, and rejects a cursor from another scope', async () => {
  const state = setup();
  const scope = { type: 'TENANT' as const, tenantId: 't1' };
  const created = [
    await state.service.createGroup(actor, { scope, parentId: null, name: 'g1', orderKey: 'a', expectedScopeVersion: 1 }),
    await state.service.createGroup(actor, { scope, parentId: null, name: 'g2', orderKey: 'b', expectedScopeVersion: 2 }),
    await state.service.createGroup(actor, { scope, parentId: null, name: 'g3', orderKey: 'c', expectedScopeVersion: 3 }),
  ];
  const orderedIds = created.map(node => node.id).sort();
  const first = await state.service.listPage(actor, scope, 2);
  assert.deepEqual(first.items.map(node => node.id), orderedIds.slice(0, 2));
  assert.ok(first.nextCursor);
  const second = await state.service.listPage(actor, scope, 2, first.nextCursor!);
  assert.deepEqual(second.items.map(node => node.id), orderedIds.slice(2));
  assert.equal(second.nextCursor, null);
  await assert.rejects(state.service.listPage(actor, { type: 'TENANT', tenantId: 't2' }, 2, first.nextCursor!), /INVALID_INPUT/);
  assert.equal(state.checks.at(-1), 't1:config:read');
});

test('config page fails closed instead of reading the whole scope when the bounded query is unavailable', async () => {
  let fullListCalls = 0;
  const service = new ConfigNodeService({ async transaction<T>(work: (tx: never) => Promise<T>) {
    return work({ configNodes: { async list() { fullListCalls += 1; return []; } } } as never);
  } }, {
    async checkManagement() {},
    async checkPlatform() {},
  }, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' });

  const outcome = await service.listPage(actor, { type: 'TENANT', tenantId: 't1' }, 20).then(() => null, error => error);
  assert.ok(outcome instanceof TenantError && outcome.code === 'CONFLICT');
  assert.equal(fullListCalls, 0);
});

test('CLEAR and UNSET remove the secret binding before updating or deleting the config node', async () => {
  const state = setup();
  const group = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const secret = await state.service.createValueWithSecretRef(actor, {
    scope: group.scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'auth', key: 'token', expectedScopeVersion: 2,
  }, 'secret://vault/config-token' as never);
  const cleared = await state.service.clearValue(actor, { scope: secret.scope, nodeId: secret.id, expectedNodeVersion: secret.version, expectedScopeVersion: 4 });
  assert.equal(cleared.secretConfigured, undefined);
  assert.deepEqual(cleared.setting, { mode: 'CLEAR' });
  assert.equal(cleared.version, 4);

  const rebound = await state.service.setValueWithSecretRef(actor, { scope: secret.scope, nodeId: secret.id, expectedNodeVersion: cleared.version,
    expectedScopeVersion: 6, secretRef: 'secret://vault/config-token-v2' as never });
  const removed = await state.service.unsetValue(actor, { scope: secret.scope, nodeId: secret.id, expectedNodeVersion: rebound.version, expectedScopeVersion: 8 });
  assert.equal(removed, null);
  assert.equal(state.nodes.some(node => node.id === secret.id), false);
});


test('patchConfigNode atomically moves and renames a group while preserving tree invariants', async () => {
  const state = setup();
  const root = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const other = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: null, name: 'other', orderKey: 'b', expectedScopeVersion: 2 });
  const child = await state.service.createGroup(actor, { scope: { type: 'TENANT', tenantId: 't1' }, parentId: root.id, name: 'child', orderKey: 'a', expectedScopeVersion: 3 });
  const updated = await state.service.patchNode(actor, {
    scope: root.scope, nodeId: child.id, expectedNodeVersion: 1, expectedScopeVersion: 4,
    change: { parentId: other.id, name: 'renamed', orderKey: 'z' },
  });
  assert.equal(updated.parentId, other.id);
  assert.equal(updated.name, 'renamed');
  assert.equal(updated.version, 2);
  assert.equal(state.audit.length, 4);
  assert.equal(state.outbox.length, 4);
  await assert.rejects(state.service.patchNode(actor, {
    scope: root.scope, nodeId: other.id, expectedNodeVersion: 1, expectedScopeVersion: 5,
    change: { parentId: child.id },
  }), /INVALID_TREE/);
});

test('patchConfigNode keeps secretRef binding metadata out of the node repository update', async () => {
  const state = setup();
  const scope = { type: 'TENANT' as const, tenantId: 't1' };
  const group = await state.service.createGroup(actor, { scope, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const value = await state.service.createValue(actor, { scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'auth', key: 'token',
    setting: { mode: 'SET', value: 'old' }, expectedScopeVersion: 2 });
  const updated = await state.service.patchNode(actor, { scope, nodeId: value.id, expectedNodeVersion: value.version, expectedScopeVersion: 3,
    change: { secretRef: 'secret://vault/config-token' as never } });
  assert.equal(updated.type === 'VALUE' ? updated.secretConfigured : false, true);
  assert.deepEqual(state.configNodeChanges.at(-1), { setting: { mode: 'SET', value: null } });
  assert.equal(JSON.stringify(state.configNodeChanges).includes('secret://vault/config-token'), false);
});

test('patchConfigNode rejects secretRef on a group without writing node, audit, or outbox state', async () => {
  const state = setup();
  const scope = { type: 'TENANT' as const, tenantId: 't1' };
  const group = await state.service.createGroup(actor, { scope, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const auditCount = state.audit.length;
  const outboxCount = state.outbox.length;

  await assert.rejects(state.service.patchNode(actor, {
    scope, nodeId: group.id, expectedNodeVersion: group.version, expectedScopeVersion: 2,
    change: { secretRef: 'secret://vault/group-secret' as never },
  }), /INVALID_INPUT/);

  assert.deepEqual(state.nodes.find(node => node.id === group.id), group);
  assert.equal(state.audit.length, auditCount);
  assert.equal(state.outbox.length, outboxCount);
  assert.equal(state.configNodeChanges.length, 0);
});


test('setValueWithSecretRef claims and replays its completed idempotency result', async () => {
  const state = setup();
  const scope = { type: 'TENANT' as const, tenantId: 'secret-idempotency-tenant' };
  const group = await state.service.createGroup(actor, { scope, parentId: null, name: 'root', orderKey: 'a', expectedScopeVersion: 1 });
  const value = await state.service.createValue(actor, { scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'auth', key: 'token',
    setting: { mode: 'SET', value: 'before' }, expectedScopeVersion: 2 });
  const command = { scope, nodeId: value.id, expectedNodeVersion: value.version, expectedScopeVersion: 3,
    secretRef: 'secret://vault/idempotency-token' as never };
  const options = { requestId: 'secret-set-request', idempotency: { key: 'secret-set-key', inputHash: 'a'.repeat(64) } };

  const first = await state.service.setValueWithSecretRef(actor, command, options);
  const auditCount = state.audit.length;
  const outboxCount = state.outbox.length;
  const replay = await state.service.setValueWithSecretRef(actor, command, options);

  assert.deepEqual(replay, first);
  assert.equal(state.idempotencyCalls[0]?.operation, 'node.value.secret.set');
  assert.equal(state.idempotencyCalls.length, 2);
  assert.equal(state.audit.length, auditCount, 'replay must not duplicate the audit event');
  assert.equal(state.outbox.length, outboxCount, 'replay must not duplicate the outbox event');
  await assert.rejects(state.service.setValueWithSecretRef(actor, command, {
    ...options, idempotency: { ...options.idempotency, inputHash: 'b'.repeat(64) },
  }), /IDEMPOTENCY_CONFLICT/);
});
