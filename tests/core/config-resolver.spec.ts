import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfigValue } from '../../packages/tenant-core/src/policies/config-resolver.js';
import type { ConfigCandidate } from '../../packages/tenant-core/src/policies/config-resolver.js';

const lineage = ['child', 'parent', 'root'] as const;
const candidate = (sourceTenantId: string | null, value: unknown, version = 1): ConfigCandidate => ({
  originNodeId: `node-${sourceTenantId ?? 'platform'}`,
  namespace: 'ui',
  key: 'color',
  sourceTenantId,
  setting: value as NonNullable<ConfigCandidate['setting']>,
  version,
});

test('T15 resolves the nearest tenant value before ancestors and platform defaults', () => {
  const resolved = resolveConfigValue({
    targetTenantId: 'child',
    tenantLineage: lineage,
    namespace: 'ui',
    key: 'color',
    candidates: [candidate(null, { mode: 'SET', value: 'platform' }), candidate('root', { mode: 'SET', value: 'root' }),
      candidate('child', { mode: 'SET', value: 'child' }), candidate('parent', { mode: 'SET', value: 'parent' })],
  });

  assert.deepEqual(resolved, {
    originNodeId: 'node-child', namespace: 'ui', key: 'color', setting: { mode: 'SET', value: 'child' }, sourceTenantId: 'child',
    inheritancePath: ['child'], version: 1,
  });
});

test('T15 uses nearest ancestor and CLEAR stops inheritance', () => {
  const parentValue = resolveConfigValue({
    targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color',
    candidates: [candidate('root', { mode: 'SET', value: 'root' }), candidate('parent', { mode: 'SET', value: 'parent' })],
  });
  assert.equal(parentValue?.sourceTenantId, 'parent');
  assert.deepEqual(parentValue?.inheritancePath, ['child', 'parent']);

  const cleared = resolveConfigValue({
    targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color',
    candidates: [candidate(null, { mode: 'SET', value: 'platform' }), candidate('root', { mode: 'SET', value: 'root' }),
      candidate('parent', { mode: 'CLEAR' })],
  });
  assert.deepEqual(cleared, {
    originNodeId: 'node-parent', namespace: 'ui', key: 'color', setting: { mode: 'CLEAR' }, sourceTenantId: 'parent',
    inheritancePath: ['child', 'parent'], version: 1,
  });
});

test('T16 preserves SET null, empty string, zero and false as explicit values', () => {
  for (const value of [null, '', 0, false]) {
    const resolved = resolveConfigValue({
      targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [candidate('child', { mode: 'SET', value }, 7)],
    });
    assert.deepEqual(resolved?.setting, { mode: 'SET', value });
    assert.equal(resolved?.version, 7);
  }
});

test('platform default is selected after the full tenant lineage and missing values return null', () => {
  const platform = resolveConfigValue({
    targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color',
    candidates: [candidate(null, { mode: 'SET', value: 'platform' })],
  });
  assert.equal(platform?.sourceTenantId, null);
  assert.deepEqual(platform?.inheritancePath, [...lineage]);
  assert.equal(resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'missing', candidates: [] }), null);
});

test('unrelated tenant, namespace and key candidates do not affect resolution', () => {
  const resolved = resolveConfigValue({
    targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color',
    candidates: [
      candidate('foreign', { mode: 'SET', value: 'foreign' }),
      { ...candidate('child', { mode: 'SET', value: 'other namespace' }), namespace: 'system' },
      { ...candidate('child', { mode: 'SET', value: 'other key' }), key: 'size' },
      candidate('root', { mode: 'SET', value: 'root' }),
    ],
  });
  assert.equal((resolved?.setting as { mode: 'SET'; value: string }).value, 'root');
});

test('malformed settings on unrelated candidates do not block exact resolution', () => {
  const malformed = { ...candidate('foreign', { mode: 'SET', value: Number.NaN }, 0), namespace: 'system', key: 'hidden' };
  assert.equal(resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [malformed] }), null);
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [candidate('child', { mode: 'SET', value: Number.NaN })] }), /INVALID_INPUT/);
});

test('duplicate candidates and malformed lineages or versions are rejected', () => {
  const duplicate = candidate('child', { mode: 'SET', value: 'one' });
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [duplicate, duplicate] }), /INVALID_INPUT/);
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: ['parent', 'child'], namespace: 'ui', key: 'color', candidates: [] }), /INVALID_INPUT/);
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: ['child', 'child'], namespace: 'ui', key: 'color', candidates: [] }), /INVALID_INPUT/);
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [candidate('child', { mode: 'SET', value: 'bad' }, 0)] }), /INVALID_INPUT/);
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: ' ui ', key: 'color', candidates: [] }), /INVALID_INPUT/);
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [candidate('child', { mode: 'CLEAR', value: null })] }), /INVALID_INPUT/);
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [{ ...candidate('child', { mode: 'CLEAR' }), originNodeId: ' node ' }] }), /INVALID_INPUT/);
  const sparseLineage = new Array(2) as unknown as readonly string[];
  Object.assign(sparseLineage, { 0: 'child', length: 2 });
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: sparseLineage, namespace: 'ui', key: 'color', candidates: [] }), /INVALID_INPUT/);
  assert.throws(() => Reflect.apply(resolveConfigValue, undefined, [null]), /INVALID_INPUT/);
  const hostileInput = new Proxy({}, { get() { throw new Error('proxy trap executed'); } });
  assert.throws(() => Reflect.apply(resolveConfigValue, undefined, [hostileInput]), /INVALID_INPUT/);
});

test('resolved setting is detached from mutable candidate input and malformed JSON values are rejected', () => {
  const value = { mode: 'SET', value: { color: 'blue' } } as const;
  const inputCandidate = candidate('child', value);
  const resolved = resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [inputCandidate] });

  (value.value as { color: string }).color = 'red';
  assert.deepEqual(resolved?.setting, { mode: 'SET', value: { color: 'blue' } });
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color',
    candidates: [candidate('child', { mode: 'SET', value: Number.NaN })] }), /INVALID_INPUT/);
  const hostile: Record<string, unknown> = {};
  Object.defineProperty(hostile, 'boom', { enumerable: true, get() { throw new Error('getter executed'); } });
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color',
    candidates: [candidate('child', { mode: 'SET', value: hostile })] }), /INVALID_INPUT/);
});

test('secret configuration wins inheritance without returning a setting or SecretRef', () => {
  const resolved = resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [
    candidate(null, { mode: 'SET', value: 'platform' }),
    { originNodeId: 'node-child-secret', namespace: 'ui', key: 'color', sourceTenantId: 'child', version: 3, secretConfigured: true },
  ] });

  assert.deepEqual(resolved, {
    originNodeId: 'node-child-secret', namespace: 'ui', key: 'color', secretConfigured: true,
    sourceTenantId: 'child', inheritancePath: ['child'], version: 3,
  });
  assert.equal(Object.hasOwn(resolved!, 'setting'), false);
  assert.throws(() => resolveConfigValue({ targetTenantId: 'child', tenantLineage: lineage, namespace: 'ui', key: 'color', candidates: [
    { originNodeId: 'node-child-secret', namespace: 'ui', key: 'color', sourceTenantId: 'child', version: 3,
      secretConfigured: true, setting: { mode: 'SET', value: 'must-not-coexist' } } as never,
  ] }), /INVALID_INPUT/);
});
