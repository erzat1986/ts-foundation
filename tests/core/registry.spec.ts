import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { RegistryNode } from '../../packages/tenant-core/src/model/registry.js';
import { assertRegistryNodeDeletable, deriveRegistrySubtree, validateRegistryForest } from '../../packages/tenant-core/src/policies/registry-tree.js';

const moduleNode = (id: string, parentId: string | null, orderKey = id): RegistryNode => ({
  category: 'MODULE', id, parentId, code: `code-${id}`, name: id, serviceName: 'svc', description: null, orderKey, state: 'ACTIVE', version: 1,
});
const resourceNode = (id: string, parentId: string | null, orderKey = id): RegistryNode => ({
  category: 'RESOURCE', id, parentId, clientType: 'web', resType: 'menu', name: id, pagePath: null, icon: null, glyph: null, description: null,
  orderKey, state: 'ACTIVE', version: 1,
});
const sourceNode = (id: string, parentId: string | null, nodeType: 'GROUP' | 'SOURCE', orderKey = id): RegistryNode => ({
  ...(nodeType === 'GROUP'
    ? { category: 'DATASOURCE' as const, id, parentId, nodeType, name: id, orderKey, state: 'ACTIVE' as const, version: 1, description: null }
    : { category: 'DATASOURCE' as const, id, parentId, nodeType, name: id, orderKey, state: 'ACTIVE' as const, version: 1, adapterType: 'postgres', secretConfigured: true, description: null }),
});
const isCode = (code: string) => (error: unknown) => error instanceof TenantError && error.code === code;

test('module, resource and datasource trees remain independent even when IDs overlap', () => {
  const nodes = [moduleNode('root', null), resourceNode('root', null), sourceNode('root', null, 'GROUP')];
  assert.doesNotThrow(() => validateRegistryForest(nodes));
  assert.deepEqual(deriveRegistrySubtree(nodes, 'MODULE', 'root').map(entry => [entry.node.category, entry.node.id]), [['MODULE', 'root']]);
});

test('only same-category parents are accepted and datasource groups cannot hold connection fields', () => {
  assert.throws(() => validateRegistryForest([moduleNode('m', null), resourceNode('r', 'm')]), isCode('INVALID_TREE'));
  const invalid = { ...sourceNode('group', null, 'GROUP'), adapterType: 'postgres' } as RegistryNode;
  assert.throws(() => validateRegistryForest([invalid]), isCode('INVALID_INPUT'));
});

test('forest validation rejects duplicate IDs, missing parents, cycles and active children under inactive parents', () => {
  assert.throws(() => validateRegistryForest([moduleNode('same', null), moduleNode('same', null)]), isCode('INVALID_INPUT'));
  assert.throws(() => validateRegistryForest([moduleNode('child', 'missing')]), isCode('INVALID_TREE'));
  assert.throws(() => validateRegistryForest([moduleNode('a', 'b'), moduleNode('b', 'a')]), isCode('INVALID_TREE'));
  assert.throws(() => validateRegistryForest([{ ...moduleNode('parent', null), state: 'INACTIVE' }, moduleNode('child', 'parent')]), isCode('INVALID_TREE'));
});

test('derived subtree has stable preorder, path, depth and leaf metadata', () => {
  const nodes = [moduleNode('root', null), moduleNode('z', 'root', 'b'), moduleNode('b', 'root', 'a'), moduleNode('leaf', 'b', 'a')];
  const result = deriveRegistrySubtree(nodes, 'MODULE', 'root');
  assert.deepEqual(result.map(entry => [entry.node.id, entry.path, entry.depth, entry.isLeaf]), [
    ['root', ['root'], 0, false], ['b', ['root', 'b'], 1, false], ['leaf', ['root', 'b', 'leaf'], 2, true], ['z', ['root', 'z'], 1, true],
  ]);
  assert.deepEqual(deriveRegistrySubtree(nodes, 'MODULE', 'b')[0]?.path, ['root', 'b']);
});

test('subtree and forest limits fail closed', () => {
  const nodes = [moduleNode('root', null), moduleNode('child', 'root'), moduleNode('grandchild', 'child')];
  assert.throws(() => deriveRegistrySubtree(nodes, 'MODULE', 'root', { maxNodes: 1 }), isCode('TREE_LIMIT_EXCEEDED'));
  assert.throws(() => deriveRegistrySubtree(nodes, 'MODULE', 'root', { maxDepth: 1 }), isCode('TREE_LIMIT_EXCEEDED'));
  assert.throws(() => validateRegistryForest(nodes, { maxNodes: 1 }), isCode('TREE_LIMIT_EXCEEDED'));
});

test('deleted and missing subtree roots are not exposed', () => {
  assert.throws(() => deriveRegistrySubtree([], 'MODULE', 'missing'), isCode('NOT_FOUND'));
  assert.throws(() => deriveRegistrySubtree([{ ...moduleNode('gone', null), state: 'DELETED' }], 'MODULE', 'gone'), isCode('NOT_FOUND'));
});

test('deletion refuses live children and external references', () => {
  const nodes = [moduleNode('root', null), moduleNode('child', 'root')];
  assert.throws(() => assertRegistryNodeDeletable(nodes, 'MODULE', 'root', 0), isCode('INVALID_TREE'));
  assert.throws(() => assertRegistryNodeDeletable([nodes[0]!], 'MODULE', 'root', 1), isCode('INVALID_TREE'));
  assert.doesNotThrow(() => assertRegistryNodeDeletable([nodes[0]!], 'MODULE', 'root', 0));
});

test('subtree and deletion decisions reuse the validated node snapshot', () => {
  const makeFlappingChild = () => {
    let parentIdDescriptorReads = 0;
    const child = new Proxy(moduleNode('child', 'root'), {
      getOwnPropertyDescriptor(target, key) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (key !== 'parentId' || !descriptor || !('value' in descriptor)) return descriptor;
        parentIdDescriptorReads += 1;
        return { ...descriptor, value: parentIdDescriptorReads <= 2 ? 'root' : null };
      },
      get(target, key, receiver) {
        return key === 'parentId' ? null : Reflect.get(target, key, receiver);
      },
    });
    return { child, reads: () => parentIdDescriptorReads };
  };

  const subtreeInput = makeFlappingChild();
  const subtree = deriveRegistrySubtree([moduleNode('root', null), subtreeInput.child], 'MODULE', 'root');
  assert.deepEqual(subtree.map(entry => entry.node.id), ['root', 'child']);
  assert.equal(subtreeInput.reads(), 2);

  const deletionInput = makeFlappingChild();
  assert.throws(() => assertRegistryNodeDeletable([moduleNode('root', null), deletionInput.child], 'MODULE', 'root', 0), isCode('INVALID_TREE'));
  assert.equal(deletionInput.reads(), 2);
});

test('tree size limits apply separately to each category', () => {
  const nodes = [moduleNode('m', null), resourceNode('r', null), sourceNode('s', null, 'GROUP')];
  assert.doesNotThrow(() => validateRegistryForest(nodes, { maxNodes: 1 }));
});

test('registry forest enforces the documented 10,000-node category workload ceiling', () => {
  const nodes = Array.from({ length: 10_000 }, (_, index) => ({ category: 'MODULE' as const, id: `module-${index}`, parentId: null,
    name: `Module ${index}`, orderKey: `${index}`, state: 'ACTIVE' as const, version: 1, code: null, serviceName: null, description: null }));
  assert.doesNotThrow(() => validateRegistryForest(nodes));
  assert.throws(() => validateRegistryForest([...nodes, { ...nodes[0]!, id: 'module-over-limit' }]), /TREE_LIMIT_EXCEEDED/);
});

test('registry forest reports its depth limit for a reverse-ordered maximum-size chain', () => {
  const nodes = Array.from({ length: 10_000 }, (_, index) => moduleNode(`deep-${index}`,
    index === 9_999 ? null : `deep-${index + 1}`));
  assert.throws(() => validateRegistryForest(nodes), isCode('TREE_LIMIT_EXCEEDED'));
});

test('datasource pool policy rejects unsafe resource and timeout limits', () => {
  const base = sourceNode('source', null, 'SOURCE');
  assert.throws(() => validateRegistryForest([{ ...base, poolPolicy: { maxPoolSize: 1_001 } } as RegistryNode]), isCode('INVALID_INPUT'));
  assert.throws(() => validateRegistryForest([{ ...base, poolPolicy: { maxPoolSize: 1, minIdle: 2 } } as RegistryNode]), isCode('INVALID_INPUT'));
  assert.throws(() => validateRegistryForest([{ ...base, poolPolicy: { connectionTimeoutMs: 300_001 } } as RegistryNode]), isCode('INVALID_INPUT'));
  assert.throws(() => validateRegistryForest([{ ...base, poolPolicy: { maxLifetimeMs: 2_592_000_001 } } as RegistryNode]), isCode('INVALID_INPUT'));
});
