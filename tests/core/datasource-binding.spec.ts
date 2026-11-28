import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { resolveDatasourceBinding } from '../../packages/tenant-core/src/policies/datasource-binding.js';
import type { DatasourceBinding } from '../../packages/tenant-core/src/model/datasource-binding.js';
import type { DatasourceSourceNode } from '../../packages/tenant-core/src/model/registry.js';

const target = (change: Partial<DatasourceBinding> = {}): DatasourceBinding => ({
  id: 'binding-target', tenantId: 'tenant-a', moduleId: 'module-a', alias: 'orders', sourceId: null,
  fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null, state: 'ACTIVE', version: 1,
  ...change,
});
const binding = (id: string, change: Partial<DatasourceBinding> = {}): DatasourceBinding => ({
  id, tenantId: 'tenant-a', moduleId: 'module-other', alias: 'orders', sourceId: `source-${id}`,
  fallbackOrder: 'TENANT_FIRST', isDefault: true, buildState: null, state: 'ACTIVE', version: 1,
  ...change,
});
const source = (id: string, change: Partial<DatasourceSourceNode> = {}): DatasourceSourceNode => ({
  category: 'DATASOURCE', nodeType: 'SOURCE', id, parentId: null, name: `physical-${id}`, orderKey: id,
  state: 'ACTIVE', version: 1, adapterType: 'postgres', secretConfigured: true, description: null,
  poolPolicy: { maxPoolSize: 20, minIdle: 2, connectionTimeoutMs: 10_000 }, ...change,
});
const resolve = (bindingTarget: DatasourceBinding, candidates: readonly DatasourceBinding[], sources: readonly DatasourceSourceNode[]) =>
  resolveDatasourceBinding({ binding: bindingTarget, candidates: [bindingTarget, ...candidates], sources });
const isCode = (code: string) => (error: unknown) => error instanceof TenantError && error.code === code;

test('exact binding source wins without considering defaults', () => {
  const malformedFallback = {} as DatasourceBinding;
  const resolved = resolve(target({ sourceId: 'direct' }), [malformedFallback], [source('direct'), source('source-fallback')]);
  assert.deepEqual([resolved.source.id, resolved.matchedRule, resolved.alias], ['direct', 'EXACT', 'orders']);
});

test('tenant-first fallback uses an exact same-tenant default and never a different tenant', () => {
  const resolved = resolve(target(), [
    binding('wrong-tenant', { tenantId: 'tenant-b', moduleId: 'module-a' }),
    binding('same-tenant', { tenantId: 'tenant-a', moduleId: 'module-b' }),
    binding('same-module', { tenantId: 'tenant-b', moduleId: 'module-a' }),
  ], [source('source-same-tenant'), source('source-same-module')]);
  assert.deepEqual([resolved.source.id, resolved.matchedRule, resolved.alias], ['source-same-tenant', 'TENANT_DEFAULT', 'orders']);
});

test('module-first fallback cannot use another tenant binding', () => {
  const resolved = resolve(target({ fallbackOrder: 'MODULE_FIRST' }), [
    binding('same-tenant', { tenantId: 'tenant-a', moduleId: 'module-b' }),
    binding('same-module', { tenantId: 'tenant-b', moduleId: 'module-a' }),
  ], [source('source-same-tenant'), source('source-same-module')]);
  assert.deepEqual([resolved.source.id, resolved.matchedRule], ['source-same-tenant', 'TENANT_DEFAULT']);
});

test('multiple defaults at the selected scope fail with a route conflict', () => {
  assert.throws(() => resolve(target(), [binding('one'), binding('two')], [source('source-one'), source('source-two')]), isCode('CONFLICT'));
});

test('cross-tenant module candidate cannot become a fallback when no tenant default exists', () => {
  assert.throws(() => resolve(target(), [
    binding('module-default', { tenantId: 'tenant-b', moduleId: 'module-a' }),
  ], [source('source-module-default')]), isCode('ROUTE_NOT_CONFIGURED'));
});

test('same-tenant same-module default is not a module default before an owner model exists', () => {
  assert.throws(() => resolve(target({ fallbackOrder: 'MODULE_FIRST' }), [
    binding('same-tenant-same-module', { tenantId: 'tenant-a', moduleId: 'module-a' }),
  ], [source('source-module-default')]), isCode('ROUTE_NOT_CONFIGURED'));
});

test('selected source-less default fails closed without falling through to a lower-priority default', () => {
  assert.throws(() => resolve(target(), [
    binding('tenant-default-source-less', { sourceId: null }),
    binding('module-default', { tenantId: 'tenant-b', moduleId: 'module-a' }),
  ], [source('source-module-default')]), isCode('ROUTE_NOT_CONFIGURED'));

  const resolved = resolve(target({ fallbackOrder: 'MODULE_FIRST' }), [
    binding('tenant-default', { tenantId: 'tenant-a', moduleId: 'module-b' }),
    binding('module-default-source-less', { tenantId: 'tenant-b', moduleId: 'module-a', sourceId: null }),
  ], [source('source-tenant-default')]);
  assert.deepEqual([resolved.source.id, resolved.matchedRule], ['source-tenant-default', 'TENANT_DEFAULT']);
});

test('missing exact binding and inactive source fail closed', () => {
  assert.throws(() => resolve(target({ state: 'DELETED' }), [], []), isCode('ROUTE_NOT_CONFIGURED'));
  assert.throws(() => resolve(target({ sourceId: 'missing-source' }), [], []), isCode('INVALID_TREE'));
  assert.throws(() => resolve(target({ sourceId: 'disabled' }), [], [source('disabled', { state: 'INACTIVE' })]), isCode('INVALID_TREE'));
});

test('binding override replaces source values and retains source values for omitted fields', () => {
  const resolved = resolve(target({ sourceId: 'direct', poolPolicyOverride: { maxPoolSize: 8 } }), [], [source('direct')]);
  assert.deepEqual(resolved.poolPolicy, { maxPoolSize: 8, minIdle: 2, connectionTimeoutMs: 10_000 });
  assert.equal(resolved.source.name, 'physical-direct');
  assert.equal(resolved.alias, 'orders');
});

test('fallback borrows the default source but applies only the exact target binding override', () => {
  const resolved = resolve(target({ poolPolicyOverride: { maxPoolSize: 8 } }), [
    binding('tenant-default', { tenantId: 'tenant-a', moduleId: 'module-b', poolPolicyOverride: { maxPoolSize: 4 } }),
  ], [source('source-tenant-default')]);
  assert.deepEqual(resolved.poolPolicy, { maxPoolSize: 8, minIdle: 2, connectionTimeoutMs: 10_000 });
});

test('pool policy merge rejects invalid limits and hostile override objects', () => {
  assert.throws(() => resolve(target({ sourceId: 'direct', poolPolicyOverride: { maxPoolSize: 4, minIdle: 5 } }), [], [source('direct')]), isCode('INVALID_INPUT'));
  const hostile = new Proxy({}, { ownKeys() { throw new Error('secret-bearing payload'); } });
  assert.throws(() => resolve(target({ sourceId: 'direct', poolPolicyOverride: hostile as never }), [], [source('direct')]), isCode('INVALID_INPUT'));
});

test('resolved binding never copies secret or provider fields from extra source properties', () => {
  const unsafe = { ...source('direct'), secretRef: 'secret-ref', password: 'must-not-escape' } as DatasourceSourceNode;
  const resolved = resolve(target({ sourceId: 'direct' }), [], [unsafe]);
  assert.equal('secretRef' in resolved, false);
  assert.equal('password' in resolved, false);
  assert.equal('secretRef' in resolved.source, false);
  assert.equal('password' in resolved.source, false);
});
