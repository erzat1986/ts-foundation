import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigNodeService } from '../../packages/tenant-core/src/application/config-node.js';
import { MembershipService } from '../../packages/tenant-core/src/application/membership.js';
import type { ConfigNode, ConfigScope, ConfigValueNode } from '../../packages/tenant-core/src/model/config-node.js';
import type { Membership } from '../../packages/tenant-core/src/model/administration.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { TransactionScope, UnitOfWork } from '../../packages/tenant-core/src/ports/index.js';

const actor: TenantContext = {
  subjectId: 'operator-a', sessionRef: 'session-a', identityVersion: 1,
  verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'tenant-a',
};

function deferred() {
  let release!: () => void;
  let begin!: () => void;
  return {
    started: new Promise<void>(resolve => { begin = resolve; }),
    wait: new Promise<void>(resolve => { release = resolve; }),
    begin: () => begin(),
    release: () => release(),
  };
}

test('config patch binds the secret reference validated at method entry', async () => {
  const gate = deferred();
  const scope: ConfigScope = { type: 'TENANT', tenantId: 'tenant-a' };
  const group: ConfigNode = { id: 'group-a', type: 'GROUP', scope, parentId: null, name: 'root', orderKey: 'a', state: 'ACTIVE', version: 1 };
  const value: ConfigValueNode = {
    id: 'value-a', type: 'VALUE', scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'auth', key: 'token',
    setting: { mode: 'SET', value: 'old' }, state: 'ACTIVE', version: 1,
  };
  let boundRef = '';
  const tx = {
    configNodes: {
      async lockScope() {}, async getScopeVersion() { return 1; }, async list() { return [group, value]; },
      async updateNode(_scope: ConfigScope, id: string, change: Record<string, unknown>) {
        const node = { ...value, ...change, version: 3 } as ConfigNode;
        return { node, scopeVersion: 3 };
      },
    },
    secretBindings: { async set(_owner: unknown, secretRef: string) { boundRef = secretRef; return 2; } },
    async appendAudit() {}, async appendOutbox() {},
  };
  const uow = { async transaction<T>(work: (scope: TransactionScope) => Promise<T>) { return work(tx as never); } } as UnitOfWork;
  const service = new ConfigNodeService(uow as never, {
    async checkManagement() { gate.begin(); await gate.wait; }, async checkPlatform() {},
  }, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' });
  const change = { secretRef: 'secret://vault/approved' as never };

  const pending = service.patchNode(actor, {
    scope, nodeId: value.id, expectedNodeVersion: value.version, expectedScopeVersion: 1, change,
  });
  await gate.started;
  change.secretRef = 'secret://vault/replaced' as never;
  gate.release();
  await pending;

  assert.equal(boundRef, 'secret://vault/approved');
});

test('config patch enforces the expected node version captured at method entry', async () => {
  const gate = deferred();
  const scope: ConfigScope = { type: 'TENANT', tenantId: 'tenant-a' };
  const group: ConfigNode = { id: 'group-a', type: 'GROUP', scope, parentId: null, name: 'root', orderKey: 'a', state: 'ACTIVE', version: 1 };
  const value: ConfigValueNode = { id: 'value-a', type: 'VALUE', scope, parentId: group.id, name: 'token', orderKey: 'a',
    namespace: 'auth', key: 'token', setting: { mode: 'SET', value: 'old' }, state: 'ACTIVE', version: 1 };
  let updates = 0;
  const tx = { configNodes: {
    async lockScope() {}, async getScopeVersion() { return 1; }, async list() { return [group, value]; },
    async updateNode() { updates++; return { node: value, scopeVersion: 2 }; },
  }, async appendAudit() {}, async appendOutbox() {} };
  const uow = { async transaction<T>(work: (scope: TransactionScope) => Promise<T>) { return work(tx as never); } } as UnitOfWork;
  const service = new ConfigNodeService(uow as never, {
    async checkManagement() { gate.begin(); await gate.wait; }, async checkPlatform() {},
  }, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' });
  const command = { scope, nodeId: value.id, expectedNodeVersion: 2, expectedScopeVersion: 1, change: { name: 'token' } };
  command.change = { name: 'renamed' };
  const pending = service.patchNode(actor, command);
  await gate.started;
  command.expectedNodeVersion = 1;
  gate.release();
  await assert.rejects(pending, /VERSION_CONFLICT/);
  assert.equal(updates, 0);
});

test('config value mutation keeps the validated target across asynchronous authorization', async () => {
  const gate = deferred();
  const scope: ConfigScope = { type: 'TENANT', tenantId: 'tenant-a' };
  const group: ConfigNode = { id: 'group-a', type: 'GROUP', scope, parentId: null, name: 'root', orderKey: 'a', state: 'ACTIVE', version: 1 };
  const first: ConfigValueNode = { id: 'value-a', type: 'VALUE', scope, parentId: group.id, name: 'first', orderKey: 'a',
    namespace: 'auth', key: 'first', setting: { mode: 'SET', value: 'old' }, state: 'ACTIVE', version: 1 };
  const second = { ...first, id: 'value-b', name: 'second', key: 'second' };
  let updatedId = '';
  const tx = { configNodes: {
    async lockScope() {}, async getScopeVersion() { return 1; }, async list() { return [group, first, second]; },
    async updateValue(_scope: ConfigScope, id: string) { updatedId = id; return { node: first, scopeVersion: 2 }; },
  }, async appendAudit() {}, async appendOutbox() {} };
  const uow = { async transaction<T>(work: (scope: TransactionScope) => Promise<T>) { return work(tx as never); } } as UnitOfWork;
  const service = new ConfigNodeService(uow as never, {
    async checkManagement() { gate.begin(); await gate.wait; }, async checkPlatform() {},
  }, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' });
  const command = { scope, nodeId: first.id, expectedNodeVersion: 1, expectedScopeVersion: 1, setting: { mode: 'SET' as const, value: 'new' } };
  const pending = service.setValue(actor, command);
  await gate.started;
  command.nodeId = second.id;
  gate.release();
  await pending;
  assert.equal(updatedId, first.id);
});

test('config group deletion keeps the validated target across asynchronous authorization', async () => {
  const gate = deferred();
  const scope: ConfigScope = { type: 'TENANT', tenantId: 'tenant-a' };
  const first: ConfigNode = { id: 'group-a', type: 'GROUP', scope, parentId: null, name: 'first', orderKey: 'a', state: 'ACTIVE', version: 1 };
  const second: ConfigNode = { ...first, id: 'group-b', name: 'second', orderKey: 'b' };
  let deletedId = '';
  const tx = { configNodes: {
    async lockScope() {}, async getScopeVersion() { return 1; }, async list() { return [first, second]; },
    async updateGroup(_scope: ConfigScope, id: string) { deletedId = id; return { node: { ...first, id, state: 'DELETED' as const, version: 2 }, scopeVersion: 2 }; },
  }, async appendAudit() {}, async appendOutbox() {} };
  const uow = { async transaction<T>(work: (scope: TransactionScope) => Promise<T>) { return work(tx as never); } } as UnitOfWork;
  const service = new ConfigNodeService(uow as never, {
    async checkManagement() { gate.begin(); await gate.wait; }, async checkPlatform() {},
  }, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' });
  const command = { scope, groupId: first.id, expectedNodeVersion: 1, expectedScopeVersion: 1 };
  const pending = service.deleteGroup(actor, command);
  await gate.started;
  command.groupId = second.id;
  gate.release();
  await pending;
  assert.equal(deletedId, first.id);
});

test('config secret creation keeps validated namespace and key across authorization', async () => {
  const gate = deferred();
  const scope: ConfigScope = { type: 'TENANT', tenantId: 'tenant-a' };
  let inserted: ConfigNode | undefined;
  const group: ConfigNode = { id: 'group-a', type: 'GROUP', scope, parentId: null, name: 'root', orderKey: 'a', state: 'ACTIVE', version: 1 };
  const tx = {
    configNodes: { async lockScope() {}, async getScopeVersion() { return inserted ? 3 : 1; }, async list() { return inserted ? [group, inserted] : [group]; },
      async insert(node: ConfigNode) { inserted = node; return 2; } },
    secretBindings: { async getOwnerVersion() { return 1; }, async set() { return 2; } },
    async appendAudit() {}, async appendOutbox() {},
  };
  const uow = { async transaction<T>(work: (scope: TransactionScope) => Promise<T>) { return work(tx as never); } } as UnitOfWork;
  const service = new ConfigNodeService(uow as never, {
    async checkManagement() { gate.begin(); await gate.wait; }, async checkPlatform() {},
  }, () => 'node-a', { now: () => '2026-01-01T00:00:00.000Z' });
  const command = { scope, parentId: group.id, name: 'token', orderKey: 'a', namespace: 'auth', key: 'approved', expectedScopeVersion: 1 };
  const pending = service.createValueWithSecretRef(actor, command, 'secret://vault/token' as never);
  await gate.started;
  command.namespace = 'changed';
  command.key = 'changed';
  gate.release();
  await pending;
  assert.equal(inserted?.type === 'VALUE' ? inserted.namespace : '', 'auth');
  assert.equal(inserted?.type === 'VALUE' ? inserted.key : '', 'approved');
});

test('config group listing keeps the validated group ID across asynchronous authorization', async () => {
  const gate = deferred();
  const scope: ConfigScope = { type: 'TENANT', tenantId: 'tenant-a' };
  let listedGroupId = '';
  const tx = { configNodes: { async listSubtree(_scope: ConfigScope, groupId: string) {
    listedGroupId = groupId;
    return [{ id: groupId, type: 'GROUP' as const, scope, parentId: null, name: 'root', orderKey: 'a', state: 'ACTIVE' as const, version: 1 }];
  } } };
  const uow = { async transaction<T>(work: (scope: TransactionScope) => Promise<T>) { return work(tx as never); } } as UnitOfWork;
  const service = new ConfigNodeService(uow as never, {
    async checkManagement() { gate.begin(); await gate.wait; }, async checkPlatform() {},
  }, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' });
  const input = { scope, groupId: 'group-a' };
  const pending = service.listConfigGroup(actor, input);
  await gate.started;
  input.groupId = 'group-b';
  gate.release();
  await pending;
  assert.equal(listedGroupId, 'group-a');
});

test('member patch uses the state validated before asynchronous membership reads', async () => {
  const gate = deferred();
  const member: Membership = { tenantId: 'tenant-a', subjectId: 'subject-a', state: 'ACTIVE', version: 1 };
  let capturedRequestedState = '';
  const tx = {
    tenants: { async lockTree() {} },
    identities: {
      async verifyIdentity() {}, async getMembership() { gate.begin(); await gate.wait; return member; },
      async getEnabledSubjectVersion() { return 1; },
    },
    management: { async checkManagement() {} },
  };
  const uow = { async transaction<T>(work: (scope: TransactionScope) => Promise<T>) { return work(tx as never); } } as UnitOfWork;
  const changes = { async run(_actor: TenantContext, target: { readonly patch?: { readonly requestedState: string } }) {
    capturedRequestedState = target.patch?.requestedState ?? '';
    return { status: 'APPLIED', value: member };
  } };
  const service = new MembershipService(uow, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' }, changes as never);
  const command = { expectedVersion: 1, state: 'INACTIVE' as 'ACTIVE' | 'INACTIVE' };

  const pending = service.patchMember(actor, member.tenantId, member.subjectId, command);
  await gate.started;
  command.state = 'ACTIVE';
  gate.release();
  await pending;

  assert.equal(capturedRequestedState, 'REVOKED');
});

test('member add uses the validated idempotency key and request ID after asynchronous verification', async () => {
  const gate = deferred();
  let capturedKey = '';
  let capturedRequestId = '';
  const tx = {
    tenants: { async lockTree() {} },
    identities: {
      async verifyIdentity() { gate.begin(); await gate.wait; }, async assertMembershipNotPending() {},
      async addMember(tenantId: string, subjectId: string) { return { tenantId, subjectId, state: 'ACTIVE' as const, version: 1 }; },
    },
    management: { async checkManagement() {} },
    idempotency: {
      async claimIdempotency(key: { readonly key: string }) {
        capturedKey = key.key;
        return { status: 'CLAIMED' as const, ownerToken: 'owner-a' };
      },
      async completeIdempotency() {},
    },
    async appendAudit(entry: { readonly requestId?: string }) { capturedRequestId = entry.requestId ?? ''; },
    async appendOutbox() {},
  };
  const uow = { async transaction<T>(work: (scope: TransactionScope) => Promise<T>) { return work(tx as never); } } as UnitOfWork;
  const service = new MembershipService(uow, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' }, {} as never);
  const options = { requestId: 'request-a', idempotency: { key: 'key-a', inputHash: 'a'.repeat(64) } };

  const pending = service.addMember(actor, 'tenant-a', 'subject-a', options);
  await gate.started;
  options.requestId = 'request-b';
  options.idempotency.key = 'key-b';
  gate.release();
  await pending;

  assert.equal(capturedKey, 'key-a');
  assert.equal(capturedRequestId, 'request-a');
});
