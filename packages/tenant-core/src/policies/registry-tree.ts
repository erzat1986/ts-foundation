import { TenantError } from '../model/error.js';
import type { RegistryCategory, RegistryNode, RegistryTreeEntry } from '../model/registry.js';
import { normalizePoolPolicy } from './pool-policy.js';

export { MAX_REGISTRY_POOL_LIFETIME_MS, MAX_REGISTRY_POOL_SIZE, MAX_REGISTRY_POOL_TIMEOUT_MS } from './pool-policy.js';

export const MAX_REGISTRY_DEPTH = 64;
export const MAX_REGISTRY_NODES = 10_000;
export interface RegistryTreeLimits { readonly maxDepth?: number; readonly maxNodes?: number; }

/** 校验独立登记树的父子关系；category是树身份的一部分，ID相同也不能跨树挂接。 */
export function validateRegistryForest(nodes: readonly RegistryNode[], limits: RegistryTreeLimits = {}): void {
  normalizeAndValidateRegistryForest(nodes, limits);
}

function normalizeAndValidateRegistryForest(nodes: readonly RegistryNode[], limits: RegistryTreeLimits = {}): readonly RegistryNode[] {
  const { maxDepth, maxNodes } = normalizeLimits(limits);
  if (!Array.isArray(nodes)) throw new TenantError('INVALID_INPUT');
  const byKey = new Map<string, RegistryNode>();
  const categoryCounts = new Map<RegistryCategory, number>();
  for (const candidate of nodes as readonly unknown[]) {
    const node = normalizeNode(candidate);
    const key = nodeKey(node.category, node.id);
    if (byKey.has(key)) throw new TenantError('INVALID_INPUT');
    byKey.set(key, node);
    const count = (categoryCounts.get(node.category) ?? 0) + 1;
    if (count > maxNodes) throw new TenantError('TREE_LIMIT_EXCEEDED');
    categoryCounts.set(node.category, count);
  }
  for (const node of byKey.values()) {
    if (node.parentId === null) continue;
    const parent = byKey.get(nodeKey(node.category, node.parentId));
    if (!parent || parent.category !== node.category || parent.state === 'DELETED' && node.state !== 'DELETED' ||
        parent.state !== 'ACTIVE' && node.state === 'ACTIVE') throw new TenantError('INVALID_TREE');
  }
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const getDepth = (node: RegistryNode): number => {
    const chain: RegistryNode[] = [];
    let cursor = node;
    let depth = -1;
    while (true) {
      const key = nodeKey(cursor.category, cursor.id);
      const cached = depths.get(key);
      if (cached !== undefined) { depth = cached; break; }
      if (visiting.has(key)) throw new TenantError('INVALID_TREE');
      visiting.add(key);
      chain.push(cursor);
      if (chain.length > maxDepth + 1) throw new TenantError('TREE_LIMIT_EXCEEDED');
      if (cursor.parentId === null) break;
      cursor = byKey.get(nodeKey(cursor.category, cursor.parentId))!;
    }
    for (let index = chain.length - 1; index >= 0; index--) {
      const current = chain[index]!;
      depth += 1;
      if (depth > maxDepth) throw new TenantError('TREE_LIMIT_EXCEEDED');
      const key = nodeKey(current.category, current.id);
      depths.set(key, depth);
      visiting.delete(key);
    }
    return depths.get(nodeKey(node.category, node.id))!;
  };
  for (const node of byKey.values()) getDepth(node);
  return Object.freeze([...byKey.values()]);
}

/** 返回指定树的稳定先序快照；path/depth/leaf始终由父链派生，不接受客户端写入。 */
export function deriveRegistrySubtree(nodes: readonly RegistryNode[], category: RegistryCategory, rootId: string,
  limits: RegistryTreeLimits = {}): readonly RegistryTreeEntry[] {
  if (!validCategory(category) || !validText(rootId)) throw new TenantError('INVALID_INPUT');
  const normalizedLimits = normalizeLimits(limits);
  const forest = normalizeAndValidateRegistryForest(nodes, normalizedLimits);
  const selected = forest.filter(node => node.category === category);
  const byId = new Map(selected.map(node => [node.id, node]));
  const root = byId.get(rootId);
  if (!root || root.state === 'DELETED') throw new TenantError('NOT_FOUND');
  const reversePath: string[] = [];
  let cursor: RegistryNode | undefined = root;
  while (cursor) {
    reversePath.push(cursor.id);
    cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId);
  }
  const rootPath = reversePath.reverse();
  const rootDepth = rootPath.length - 1;
  const children = new Map<string, RegistryNode[]>();
  for (const node of selected) {
    if (node.parentId === null) continue;
    const group = children.get(node.parentId) ?? [];
    group.push(node);
    children.set(node.parentId, group);
  }
  const result: RegistryTreeEntry[] = [];
  const visit = (node: RegistryNode, path: readonly string[], depth: number): void => {
    if (node.state === 'DELETED') return;
    if (depth > normalizedLimits.maxDepth || result.length >= normalizedLimits.maxNodes) throw new TenantError('TREE_LIMIT_EXCEEDED');
    const nextPath = [...path, node.id];
    const visibleChildren = (children.get(node.id) ?? []).filter(child => child.state !== 'DELETED').sort(compareNodes);
    result.push({ node, path: nextPath, depth, isLeaf: visibleChildren.length === 0 });
    for (const child of visibleChildren) visit(child, nextPath, depth + 1);
  };
  visit(root, rootPath.slice(0, -1), rootDepth);
  return result;
}

export function assertRegistryNodeDeletable(nodes: readonly RegistryNode[], category: RegistryCategory, id: string, referenceCount: number): void {
  if (!Array.isArray(nodes) || !validCategory(category) || !validText(id) || !Number.isSafeInteger(referenceCount) || referenceCount < 0) throw new TenantError('INVALID_INPUT');
  const forest = normalizeAndValidateRegistryForest(nodes);
  const node = forest.find(item => item.category === category && item.id === id);
  if (!node || node.state === 'DELETED') throw new TenantError('NOT_FOUND');
  if (referenceCount > 0 || forest.some(item => item.category === category && item.parentId === id && item.state !== 'DELETED')) throw new TenantError('INVALID_TREE');
}

function normalizeNode(value: unknown): RegistryNode {
  const base = ['category', 'id', 'parentId', 'name', 'orderKey', 'state', 'version'];
  const category = read(value, 'category');
  const nodeType = readOptional(value, 'nodeType');
  let allowed: string[];
  if (category === 'MODULE') allowed = [...base, 'code', 'serviceName', 'description'];
  else if (category === 'RESOURCE') allowed = [...base, 'code', 'clientType', 'resType', 'pagePath', 'icon', 'glyph', 'description'];
  else if (category === 'DATASOURCE' && nodeType === 'GROUP') allowed = [...base, 'nodeType', 'description'];
  else if (category === 'DATASOURCE' && nodeType === 'SOURCE') allowed = [...base, 'nodeType', 'adapterType', 'poolPolicy', 'secretConfigured', 'description'];
  else throw new TenantError('INVALID_INPUT');
  assertKeys(value, allowed);
  const id = read(value, 'id'); const parentId = read(value, 'parentId'); const name = read(value, 'name'); const orderKey = read(value, 'orderKey');
  const state = read(value, 'state'); const version = read(value, 'version');
  if (!validText(id) || id.length > 128 || (parentId !== null && (!validText(parentId) || parentId.length > 128)) ||
      !validText(name) || name.length > 200 || !validText(orderKey) || orderKey.length > 128 ||
      !['ACTIVE', 'INACTIVE', 'DELETED'].includes(String(state)) || !Number.isSafeInteger(version) || Number(version) < 1) throw new TenantError('INVALID_INPUT');
  const common = { category, id, parentId: parentId as string | null, name, orderKey, state: state as 'ACTIVE' | 'INACTIVE' | 'DELETED', version: version as number };
  if (category === 'MODULE') return { ...common, category, code: nullableText(read(value, 'code')), serviceName: nullableText(read(value, 'serviceName')),
    description: nullableText(read(value, 'description')) };
  if (category === 'RESOURCE') { const code = readOptional(value, 'code'); return { ...common, category, ...(code === undefined ? {} : { code: nullableText(code, 500) }), clientType: nullableText(read(value, 'clientType')), resType: nullableText(read(value, 'resType')),
    pagePath: nullableText(read(value, 'pagePath')), icon: nullableText(read(value, 'icon')), glyph: nullableText(read(value, 'glyph')), description: nullableText(read(value, 'description')) }; }
  const description = nullableText(read(value, 'description'));
  if (nodeType === 'GROUP') return { ...common, category, nodeType, description };
  if (nodeType !== 'SOURCE') throw new TenantError('INVALID_INPUT');
  const adapterType = read(value, 'adapterType'); const secretConfigured = read(value, 'secretConfigured');
  if (!validText(adapterType) || typeof secretConfigured !== 'boolean') throw new TenantError('INVALID_INPUT');
  const poolPolicy = readOptional(value, 'poolPolicy');
  return { ...common, category, nodeType, adapterType, ...(poolPolicy === undefined ? {} : { poolPolicy: normalizePoolPolicy(poolPolicy) }), secretConfigured, description };
}
function normalizeLimits(limits: RegistryTreeLimits): { readonly maxDepth: number; readonly maxNodes: number } {
  if (!limits || typeof limits !== 'object') throw new TenantError('INVALID_INPUT');
  const maxDepth = limits.maxDepth ?? MAX_REGISTRY_DEPTH; const maxNodes = limits.maxNodes ?? MAX_REGISTRY_NODES;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_REGISTRY_DEPTH || !Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > MAX_REGISTRY_NODES) throw new TenantError('INVALID_INPUT');
  return { maxDepth, maxNodes };
}
function assertKeys(value: unknown, allowed: readonly string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TenantError('INVALID_INPUT');
  let keys: PropertyKey[];
  try { keys = Reflect.ownKeys(value); } catch { throw new TenantError('INVALID_INPUT'); }
  if (keys.some(key => typeof key !== 'string' || !allowed.includes(key))) throw new TenantError('INVALID_INPUT');
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new TenantError('INVALID_INPUT');
  }
}
function read(value: unknown, key: string): unknown { const result = readOptional(value, key); if (result === undefined) throw new TenantError('INVALID_INPUT'); return result; }
function readOptional(value: unknown, key: string): unknown {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return undefined;
    if (!descriptor.enumerable || !('value' in descriptor)) throw new Error();
    return descriptor.value;
  } catch { throw new TenantError('INVALID_INPUT'); }
}
function nullableText(value: unknown, maxLength = 2_000): string | null {
  if (value === null) return null;
  if (!validText(value) || value.length > maxLength) throw new TenantError('INVALID_INPUT');
  return value;
}
function validText(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.trim() === value; }
function validCategory(value: unknown): value is RegistryCategory { return value === 'MODULE' || value === 'RESOURCE' || value === 'DATASOURCE'; }
function nodeKey(category: RegistryCategory, id: string): string { return `${category}\0${id}`; }
function compareNodes(a: RegistryNode, b: RegistryNode): number { return compareText(a.orderKey, b.orderKey) || compareText(a.id, b.id); }
function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
