import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { isValidConfigValue, listConfigSubtree, validateConfigTree } from '../../packages/tenant-core/src/policies/config-tree.js';
import type { ConfigGroupNode, ConfigValueNode } from '../../packages/tenant-core/src/model/config-node.js';
import type { ResolvedConfig } from '../../packages/tenant-core/src/model/config.js';

// 编译期约束：秘密标记不能与普通配置值并存。
// @ts-expect-error secretConfigured只接受安全的null占位setting
const invalidSecretNode: ConfigValueNode = { id: 'v', parentId: 'g', scope: { type: 'TENANT', tenantId: 't1' }, type: 'VALUE', name: 'secret', orderKey: 'a', state: 'ACTIVE', version: 1, namespace: 'ui', key: 'token', setting: { mode: 'SET', value: 'plaintext' }, secretConfigured: true };
// @ts-expect-error secret resolved config不能同时包含setting
const invalidResolvedSecret: ResolvedConfig = { originNodeId: 'v', namespace: 'ui', key: 'token', sourceTenantId: 't1', inheritancePath: ['t1'], version: 1, setting: { mode: 'SET', value: null }, secretConfigured: true };
void [invalidSecretNode, invalidResolvedSecret];

const group = (id: string, parentId: string | null, orderKey = 'a', scope = { type: 'TENANT' as const, tenantId: 't1' }): ConfigGroupNode => ({
  id, parentId, scope, type: 'GROUP', name: id, orderKey, state: 'ACTIVE', version: 1,
});
const value = (id: string, parentId: string | null, key: string, orderKey = 'a', scope = { type: 'TENANT' as const, tenantId: 't1' }): ConfigValueNode => ({
  id, parentId, scope, type: 'VALUE', name: id, orderKey, state: 'ACTIVE', version: 1,
  namespace: 'ui', key, setting: { mode: 'SET', value: key },
});

test('config nodes separate GROUP and VALUE fields and reject malformed scope/version', () => {
  assert.throws(() => validateConfigTree([group('bad', null), { ...value('v', 'bad', 'color'), namespace: '', version: 0 }]), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => validateConfigTree([{ ...group('bad', null), scope: { type: 'TENANT', tenantId: ' ' } }]), /INVALID_INPUT/);
  assert.throws(() => validateConfigTree([value('root-value', null, 'color')]), /INVALID_TREE/);
  assert.throws(() => validateConfigTree([group('secret-parent', null), {
    ...value('secret-value', 'secret-parent', 'token'), secretConfigured: true, setting: { mode: 'SET', value: 'must-not-coexist' },
  } as never]), /INVALID_INPUT/);
  assert.throws(() => validateConfigTree([{ ...group('null-scope', null), scope: null } as never]), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('configuration tree converts throwing node getters and proxy traps to INVALID_INPUT', () => {
  const throwingGetter = Object.defineProperty({ ...group('hostile-getter', null) }, 'id', {
    enumerable: true, get() { throw new Error('getter failure'); },
  });
  const hostileProxy = new Proxy(group('hostile-proxy', null), { get() { throw new Error('proxy failure'); } });
  for (const node of [throwingGetter, hostileProxy]) {
    assert.throws(() => validateConfigTree([node] as never), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  }
});

test('configuration tree and requested subtree reject inputs above the shared node bound', () => {
  const nodes = [group('g-0', null), ...Array.from({ length: 10_000 }, (_, index) => group(`child-${index}`, 'g-0'))];
  assert.throws(() => validateConfigTree(nodes), (error: unknown) => error instanceof TenantError && error.code === 'TREE_LIMIT_EXCEEDED');
  assert.throws(() => listConfigSubtree(nodes, 'g-0'), (error: unknown) => error instanceof TenantError && error.code === 'TREE_LIMIT_EXCEEDED');
});

test('a configuration subtree at capacity excludes its ancestor from the result limit', () => {
  const nodes = [group('ancestor', null), group('root', 'ancestor'),
    ...Array.from({ length: 9_999 }, (_, index) => group(`child-${index}`, 'root'))];
  assert.equal(listConfigSubtree(nodes, 'root').length, 10_000);
  assert.throws(() => listConfigSubtree([...nodes, group('overflow', 'root')], 'root'), /TREE_LIMIT_EXCEEDED/);
});

test('active configuration nodes cannot be stored under inactive groups', () => {
  assert.throws(() => validateConfigTree([
    { ...group('inactive', null), state: 'INACTIVE' }, value('active-child', 'inactive', 'color'),
  ]), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
});

test('deleted values do not reserve a namespace/key for a replacement', () => {
  const deleted = { ...value('old', 'root', 'color'), state: 'DELETED' as const };
  assert.doesNotThrow(() => validateConfigTree([group('root', null), deleted, value('replacement', 'root', 'color')]));
});

test('active children cannot remain under a deleted group', () => {
  assert.throws(() => validateConfigTree([
    { ...group('root', null), state: 'DELETED' }, value('child', 'root', 'color'),
  ]), /INVALID_TREE/);
});

test('configuration parent must be a GROUP in the exact same scope and cycles are rejected', () => {
  assert.throws(() => validateConfigTree([group('g', null), value('v', 'g', 'color', 'a', { type: 'TENANT', tenantId: 'other' })]), /INVALID_TREE/);
  assert.throws(() => validateConfigTree([group('g1', 'g2'), group('g2', 'g1')]), /INVALID_TREE/);
  assert.throws(() => validateConfigTree([group('g', null), value('v1', 'g', 'color'), value('v2', 'g', 'color')]), /INVALID_INPUT/);
});

test('group listing uses exact parent links and stable orderKey then id', () => {
  const nodes = [group('root', null), group('g10', 'root', 'b'), group('g1', 'root', 'a'), value('child-a', 'g1', 'color', 'a'), value('child-b', 'g1', 'size', 'a'), value('similar-id', 'g10', 'background')];
  validateConfigTree(nodes);
  assert.deepEqual(listConfigSubtree(nodes, 'g1').map(node => node.id), ['g1', 'child-a', 'child-b']);
  assert.deepEqual(listConfigSubtree(nodes, 'root').map(node => node.id), ['root', 'g1', 'child-a', 'child-b', 'g10', 'similar-id']);
  assert.throws(() => listConfigSubtree(nodes, 'missing'), /NOT_FOUND/);
});

test('group listing validates the requested subtree without depending on unrelated records', () => {
  const root = group('requested', null);
  const child = value('requested-value', 'requested', 'color');
  const unrelated = { ...group('broken-unrelated', null), state: 'INVALID' as never };
  assert.deepEqual(listConfigSubtree([root, child, unrelated], 'requested').map(node => node.id), ['requested', 'requested-value']);
  const malformed = { ...child, setting: { mode: 'SET', value: Number.NaN } } as unknown as ConfigValueNode;
  assert.throws(() => listConfigSubtree([root, malformed], 'requested'), /INVALID_INPUT/);
});

test('group listing detects cycles that cross the requested subtree root', () => {
  assert.throws(() => listConfigSubtree([group('cycle-a', 'cycle-b'), group('cycle-b', 'cycle-a')], 'cycle-a'), /INVALID_TREE/);
});

test('configuration values reject own toJSON hooks before snapshot serialization', () => {
  const valueWithHook = { color: 'blue' };
  Object.defineProperty(valueWithHook, 'toJSON', { enumerable: false, value: () => 'mutated' });
  assert.equal(isValidConfigValue({ mode: 'SET', value: valueWithHook }), false);
  const malformed = { ...value('v', 'g', 'color'), setting: { mode: 'SET', value: valueWithHook } } as unknown as ConfigValueNode;
  assert.throws(() => validateConfigTree([malformed, group('g', null)]), /INVALID_INPUT/);
});

test('configuration values reject extra keys and accessors without invoking getters', () => {
  let getterCalls = 0;
  const setting = { mode: 'SET', value: 'ok' } as Record<string, unknown>;
  Object.defineProperty(setting, 'extra', { enumerable: true, get() { getterCalls += 1; return 1n; } });
  assert.equal(isValidConfigValue(setting), false);
  assert.equal(getterCalls, 0);
  const nested = Object.defineProperty({}, 'unsafe', { enumerable: true, get() { getterCalls += 1; return 'value'; } });
  assert.equal(isValidConfigValue({ mode: 'SET', value: nested }), false);
  assert.equal(getterCalls, 0);
});
