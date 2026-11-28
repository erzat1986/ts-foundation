import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { DatasourceBinding } from '../../packages/tenant-core/src/model/datasource-binding.js';
import type { RegistryNode } from '../../packages/tenant-core/src/model/registry.js';
import { DatasourceBindingService } from '../../packages/tenant-core/src/application/datasource-binding.js';

const actor = { subjectId: 'admin-a', selectedTenantId: 'tenant-a', sessionRef: 'session-a', identityVersion: 1,
  verifiedAt: '2026-11-18T00:00:00.000Z' } as const;
const moduleNode = { category: 'MODULE', id: 'module-a', parentId: null, name: 'Orders', orderKey: '10', code: 'orders', serviceName: null,
  description: null, state: 'ACTIVE', version: 1 } as const;
const sourceNode = (id = 'source-a', change: Record<string, unknown> = {}) => ({ category: 'DATASOURCE', nodeType: 'SOURCE', id,
  parentId: null, name: `physical-${id}`, orderKey: id, state: 'ACTIVE', version: 1, adapterType: 'postgres', secretConfigured: true,
  description: null, poolPolicy: { maxPoolSize: 20, minIdle: 2 }, ...change });
const command = { tenantId: 'tenant-a', moduleId: 'module-a', alias: 'orders', sourceId: 'source-a', fallbackOrder: 'TENANT_FIRST',
  isDefault: false, buildState: null } as const;
const isCode = (code: string) => (error: unknown) => error instanceof TenantError && error.code === code;

function harness(options: { readonly authorized?: boolean; readonly nodes?: readonly unknown[]; readonly bindings?: readonly unknown[] } = {}) {
  const calls: string[] = [];
  const audits: unknown[] = [];
  const outbox: unknown[] = [];
  const bindings = [...(options.bindings ?? [])] as DatasourceBinding[];
  const nodes = [...(options.nodes ?? [moduleNode, sourceNode()])] as RegistryNode[];
  const repository = {
    async getByTenantAndId(tenantId: string, id: string) { calls.push('getByTenantAndId'); return bindings.find(item => item.tenantId === tenantId && item.id === id) ?? null; },
    async getExact(tenantId: string, moduleId: string, alias: string) { calls.push('getExact'); return bindings.find(item => item.tenantId === tenantId && item.moduleId === moduleId && item.alias === alias) ?? null; },
    async listByTenant(tenantId: string) { calls.push('listByTenant'); return bindings.filter(item => item.tenantId === tenantId); },
    async listByTenantPage(tenantId: string, limit: number, after: { moduleId: string; alias: string; id: string } | null) {
      calls.push('listByTenantPage');
      return bindings.filter(item => item.tenantId === tenantId && item.state !== 'DELETED'
        && (after === null || item.moduleId.localeCompare(after.moduleId) > 0
          || item.moduleId === after.moduleId && (item.alias.localeCompare(after.alias) > 0
            || item.alias === after.alias && item.id.localeCompare(after.id) > 0)))
        .sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.alias.localeCompare(b.alias) || a.id.localeCompare(b.id)).slice(0, limit);
    },
    async listFallbackCandidates() { calls.push('listFallbackCandidates'); return bindings; },
    async insert(binding: DatasourceBinding) { calls.push('insert'); bindings.push(binding); },
    async updateVersioned(binding: DatasourceBinding, expectedVersion: number) { calls.push('updateVersioned'); const index = bindings.findIndex(item => item.id === binding.id); if (index < 0 || bindings[index]?.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT'); bindings[index] = binding; },
    async disableVersioned(tenantId: string, id: string, expectedVersion: number) { calls.push('disableVersioned'); const current = bindings.find(item => item.tenantId === tenantId && item.id === id); if (!current || current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT'); const disabled = { ...current, state: 'INACTIVE' as const, version: current.version + 1 }; bindings[bindings.indexOf(current)] = disabled; return disabled; },
  };
  const tx = {
    bindings: repository,
    registry: {
      async lock(category: string) { calls.push(`lock:${category}`); },
      async list(category: string) { calls.push(`registry:list:${category}`); return nodes.filter(node => node.category === category); },
    },
    management: { async checkManagement(_actor: unknown, tenantId: string, action: string) { calls.push(`authorize:${tenantId}:${action}`); if (options.authorized === false) throw new TenantError('FORBIDDEN'); } },
    async appendAudit(entry: unknown) { audits.push(entry); },
    async appendOutbox(entry: unknown) { outbox.push(entry); },
  };
  const uow = { async transaction<T>(work: (scope: typeof tx) => Promise<T>) { return work(tx); } };
  let next = 0;
  const service = new DatasourceBindingService(uow as never, () => `generated-${++next}`, { now: () => '2026-11-18T00:00:00.000Z' });
  return { service, calls, audits, outbox, bindings, nodes };
}

test('create validates target nodes, authorizes tenant scope and writes binding references with paired events', async () => {
  const h = harness();
  const created = await h.service.create(actor, command);
  assert.deepEqual([created.id, created.tenantId, created.moduleId, created.alias, created.version], ['generated-1', 'tenant-a', 'module-a', 'orders', 1]);
  assert.ok(h.calls.indexOf('authorize:tenant-a:module-route:manage') < h.calls.indexOf('lock:MODULE'));
  assert.ok(h.calls.indexOf('lock:MODULE') < h.calls.indexOf('lock:DATASOURCE'));
  assert.equal(h.audits.length, 1);
  assert.equal(h.outbox.length, 1);
  assert.deepEqual(h.outbox[0], { eventId: 'generated-2', aggregateId: 'datasource-binding:generated-1', aggregateVersion: 1,
    type: 'module-route.binding.created', payload: { tenantId: 'tenant-a', bindingId: 'generated-1', moduleId: 'module-a', alias: 'orders' }, occurredAt: '2026-11-18T00:00:00.000Z' });
});

test('create refuses an inactive module or source before writing', async () => {
  const h = harness({ nodes: [ { ...moduleNode, state: 'INACTIVE' }, sourceNode() ] });
  await assert.rejects(h.service.create(actor, command), isCode('INVALID_TREE'));
  assert.equal(h.bindings.length, 0);
  assert.equal(h.audits.length, 0);
  assert.equal(h.outbox.length, 0);
});

test('create limits buildState to the signed 32-bit integer stored by PostgreSQL', async () => {
  const h = harness();
  await assert.rejects(h.service.create(actor, { ...command, buildState: -2_147_483_649 }), isCode('INVALID_INPUT'));
  await assert.rejects(h.service.create(actor, { ...command, buildState: 2_147_483_648 }), isCode('INVALID_INPUT'));
  assert.equal(h.bindings.length, 0);
});

test('unauthorized reads and writes perform no registry locks or mutation', async () => {
  const h = harness({ authorized: false });
  await assert.rejects(h.service.create(actor, command), isCode('FORBIDDEN'));
  await assert.rejects(h.service.list(actor, 'tenant-a'), isCode('FORBIDDEN'));
  assert.deepEqual(h.calls, ['authorize:tenant-a:module-route:manage', 'authorize:tenant-a:module-route:read']);
  assert.equal(h.bindings.length, 0);
  assert.equal(h.audits.length + h.outbox.length, 0);
});

test('update checks expected version and disable releases node references with versioned events', async () => {
  const existing = { id: 'binding-a', ...command, state: 'ACTIVE', version: 1 };
  const h = harness({ bindings: [existing] });
  assert.deepEqual(await h.service.getForManagement(actor,'tenant-a','binding-a'),existing);
  const updated = await h.service.update(actor, { ...command, bindingId: 'binding-a', expectedVersion: 1, isDefault: true,requestId:'binding-update-request' });
  assert.equal(updated.version, 2);
  assert.equal((h.audits[0] as {requestId:string}).requestId,'binding-update-request');
  assert.equal(h.audits.length, 1);
  await assert.rejects(h.service.update(actor, { ...command, bindingId: 'binding-a', expectedVersion: 1 }), isCode('VERSION_CONFLICT'));
  const disabled = await h.service.disable(actor, { tenantId: 'tenant-a', bindingId: 'binding-a', expectedVersion: 2,requestId:'binding-disable-request' });
  assert.deepEqual([disabled.state, disabled.version], ['INACTIVE', 3]);
  assert.equal((h.audits[1] as {requestId:string}).requestId,'binding-disable-request');
  assert.equal(h.audits.length, 2);
  assert.equal(h.outbox.length, 2);
});

test('list and preview require target read permission and return safe resolved source metadata', async () => {
  const exact = { id: 'binding-a', ...command, state: 'ACTIVE', version: 1, secretRef: 'must-not-escape' } as DatasourceBinding;
  const h = harness({ bindings: [exact] });
  const listed = await h.service.list(actor, 'tenant-a');
  assert.deepEqual(listed.map(item => item.id), ['binding-a']);
  assert.equal('secretRef' in listed[0]!, false);
  const resolved = await h.service.preview(actor, { tenantId: 'tenant-a', moduleId: 'module-a', alias: 'orders' });
  assert.deepEqual([resolved.matchedRule, resolved.source.id, resolved.alias], ['EXACT', 'source-a', 'orders']);
  assert.equal('secretRef' in resolved.source, false);
  assert.equal(h.audits.length + h.outbox.length, 0);
});

test('preview locks and snapshots the module and datasource registries before reading bindings', async () => {
  const exact = { id: 'binding-a', ...command, state: 'ACTIVE', version: 1 } as DatasourceBinding;
  const h = harness({ bindings: [exact] });

  await h.service.preview(actor, { tenantId: 'tenant-a', moduleId: 'module-a', alias: 'orders' });

  const moduleLock = h.calls.indexOf('lock:MODULE');
  const datasourceLock = h.calls.indexOf('lock:DATASOURCE');
  const modulesRead = h.calls.indexOf('registry:list:MODULE');
  const datasourcesRead = h.calls.indexOf('registry:list:DATASOURCE');
  const bindingRead = h.calls.indexOf('getExact');
  assert.ok(moduleLock >= 0 && moduleLock < datasourceLock);
  assert.ok(datasourceLock < modulesRead && modulesRead < datasourcesRead && datasourcesRead < bindingRead);
});
