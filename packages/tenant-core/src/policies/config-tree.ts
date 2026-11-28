import { TenantError } from '../model/error.js';
import type { ConfigNode, ConfigScope } from '../model/config-node.js';
import type { ConfigValue } from '../model/config.js';

export const MAX_CONFIG_SUBTREE_NODES = 10_000;
export const MAX_CONFIG_SCOPE_NODES = 10_000;

/** 校验完整作用域树，避免跨scope父引用、环和同scope重复配置键。 */
export function validateConfigTree(nodes: readonly ConfigNode[]): void {
  try {
    validateConfigTreeSnapshot(nodes);
  } catch (error) {
    if (error instanceof TenantError) throw error;
    throw new TenantError('INVALID_INPUT');
  }
}

function validateConfigTreeSnapshot(nodes: readonly ConfigNode[]): void {
  if (!Array.isArray(nodes)) throw new TenantError('INVALID_INPUT');
  if (nodes.length > MAX_CONFIG_SCOPE_NODES) throw new TenantError('TREE_LIMIT_EXCEEDED');
  const byId = new Map<string, ConfigNode>();
  const values = new Set<string>();
  const validatedAncestry = new Set<string>();
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || !validText(node.id) || !validText(node.name) || !validText(node.orderKey) ||
        !validScope(node.scope) || !['ACTIVE', 'INACTIVE', 'DELETED'].includes(node.state) || !Number.isSafeInteger(node.version) || node.version < 1 ||
        (node.parentId !== null && !validText(node.parentId)) || byId.has(node.id)) throw new TenantError('INVALID_INPUT');
    if (node.type === 'VALUE' && node.parentId === null) throw new TenantError('INVALID_TREE');
    if (node.type === 'GROUP') {
      if ('namespace' in node || 'key' in node || 'setting' in node) throw new TenantError('INVALID_INPUT');
    } else if (node.type === 'VALUE') {
      if (!validText(node.namespace) || !validText(node.key) || !isValidConfigValue(node.setting)
        || node.secretConfigured !== undefined && node.secretConfigured !== false && node.secretConfigured !== true
        || node.secretConfigured === true && !(node.setting.mode === 'SET' && node.setting.value === null)) throw new TenantError('INVALID_INPUT');
      if (node.state !== 'DELETED') {
        const valueKey = JSON.stringify([scopeKey(node.scope), node.namespace, node.key]);
        if (values.has(valueKey)) throw new TenantError('INVALID_INPUT');
        values.add(valueKey);
      }
    } else throw new TenantError('INVALID_INPUT');
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    if (node.parentId === null) continue;
    const parent = byId.get(node.parentId);
    if (!parent || parent.type !== 'GROUP' || (node.state !== 'DELETED' && parent.state === 'DELETED') ||
        (node.state === 'ACTIVE' && parent.state !== 'ACTIVE') || !sameScope(parent.scope, node.scope)) throw new TenantError('INVALID_TREE');
    const visited = new Set<string>();
    let current: ConfigNode | undefined = node;
    while (current) {
      if (visited.has(current.id)) throw new TenantError('INVALID_TREE');
      if (validatedAncestry.has(current.id)) break;
      visited.add(current.id);
      current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
    for (const id of visited) validatedAncestry.add(id);
  }
}

/** 精确按parentId取GROUP子树，返回稳定的先序顺序；不使用路径字符串或ID子串匹配。 */
export function listConfigSubtree(nodes: readonly ConfigNode[], groupId: string): readonly ConfigNode[] {
  if (!Array.isArray(nodes) || !validText(groupId)) throw new TenantError('INVALID_INPUT');
  // 仓储分别限制子树和校验用祖先链，因此输入可包含两部分。
  if (nodes.length > 2 * MAX_CONFIG_SUBTREE_NODES) throw new TenantError('TREE_LIMIT_EXCEEDED');
  const roots = nodes.filter(node => !!node && typeof node === 'object' && node.id === groupId);
  if (roots.length === 0) throw new TenantError('NOT_FOUND');
  if (roots.length !== 1) throw new TenantError('INVALID_INPUT');
  const root = roots[0]!;
  if (root.type !== 'GROUP') throw new TenantError('INVALID_INPUT');
  if (root.state === 'DELETED') throw new TenantError('NOT_FOUND');
  const byId = new Map<string, ConfigNode[]>();
  const childrenByParent = new Map<string, ConfigNode[]>();
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const sameId = byId.get(node.id) ?? [];
    sameId.push(node);
    byId.set(node.id, sameId);
    if (typeof node.parentId === 'string') {
      const siblings = childrenByParent.get(node.parentId) ?? [];
      siblings.push(node);
      childrenByParent.set(node.parentId, siblings);
    }
  }
  // 子树根的祖先链仍属于该读取的结构边界，不能通过把根改成无父节点掩盖环。
  const ancestors = new Set([root.id]);
  let ancestor = root;
  while (ancestor.parentId !== null) {
    if (ancestors.has(ancestor.parentId)) throw new TenantError('INVALID_TREE');
    ancestors.add(ancestor.parentId);
    if (ancestors.size - 1 > MAX_CONFIG_SUBTREE_NODES) throw new TenantError('TREE_LIMIT_EXCEEDED');
    const parents = byId.get(ancestor.parentId) ?? [];
    if (parents.length !== 1 || parents[0]!.type !== 'GROUP' || parents[0]!.state === 'DELETED' ||
        (root.state === 'ACTIVE' && parents[0]!.state !== 'ACTIVE') || !sameScope(parents[0]!.scope, root.scope)) {
      throw new TenantError('INVALID_TREE');
    }
    ancestor = parents[0]!;
  }
  // 只校验请求子树；同scope其他坏节点不能拖垮互不相关的读取。
  const selected: ConfigNode[] = [root];
  let frontier = new Set([root.id]);
  const visited = new Set(frontier);
  while (frontier.size > 0) {
    const children = [...frontier].flatMap(parentId => childrenByParent.get(parentId) ?? []);
    selected.push(...children);
    if (selected.length > MAX_CONFIG_SUBTREE_NODES) throw new TenantError('TREE_LIMIT_EXCEEDED');
    const next = new Set(children.map(node => node.id).filter(id => !visited.has(id)));
    for (const id of next) visited.add(id);
    frontier = next;
  }
  validateConfigTree(selected.map(node => node.id === root.id ? { ...node, parentId: null } as ConfigNode : node));
  const children = new Map<string, ConfigNode[]>();
  for (const node of selected) {
    if (node.parentId === null || node.state === 'DELETED') continue;
    const rows = children.get(node.parentId) ?? [];
    rows.push(node);
    children.set(node.parentId, rows);
  }
  const result: ConfigNode[] = [];
  const visit = (node: ConfigNode): void => {
    if (node.state === 'DELETED') return;
    result.push(node);
    for (const child of (children.get(node.id) ?? []).sort(compareOrder)) visit(child);
  };
  visit(root);
  return result;
}

function compareOrder(a: ConfigNode, b: ConfigNode): number { return compareText(a.orderKey, b.orderKey) || compareText(a.id, b.id); }
function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function validText(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.trim() === value; }
function validScope(scope: unknown): scope is ConfigScope {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return false;
  try {
    const type = Object.getOwnPropertyDescriptor(scope, 'type');
    if (!type || !('value' in type) || !type.enumerable) return false;
    if (type.value === 'PLATFORM') return Reflect.ownKeys(scope).length === 1;
    if (type.value !== 'TENANT') return false;
    const tenantId = Object.getOwnPropertyDescriptor(scope, 'tenantId');
    return Reflect.ownKeys(scope).length === 2 && !!tenantId && 'value' in tenantId && tenantId.enumerable === true && validText(tenantId.value);
  } catch { return false; }
}
function scopeKey(scope: ConfigScope): string { return scope.type === 'PLATFORM' ? 'PLATFORM' : JSON.stringify(['TENANT', scope.tenantId]); }
function sameScope(a: ConfigScope, b: ConfigScope): boolean { return a.type === b.type && (a.type === 'PLATFORM' || (b.type === 'TENANT' && a.tenantId === b.tenantId)); }
export function isValidConfigValue(value: unknown): value is ConfigValue {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const keys = Reflect.ownKeys(value);
    const mode = Object.getOwnPropertyDescriptor(value, 'mode');
    if (!mode || !('value' in mode) || !mode.enumerable) return false;
    if (mode.value === 'CLEAR') return keys.length === 1 && keys[0] === 'mode';
    if (mode.value !== 'SET' || keys.length !== 2 || !keys.includes('value')) return false;
    const setting = Object.getOwnPropertyDescriptor(value, 'value');
    return !!setting && 'value' in setting && setting.enumerable === true && isJsonValue(setting.value);
  } catch {
    return false;
  }
}
export function snapshotConfigValue(value: ConfigValue): ConfigValue {
  if (!isValidConfigValue(value)) throw new TenantError('INVALID_INPUT');
  return JSON.parse(JSON.stringify(value)) as ConfigValue;
}
function isJsonValue(value: unknown): boolean {
  const seen = new WeakSet<object>();
  const visit = (item: unknown, depth: number): boolean => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return true;
    if (typeof item === 'number') return Number.isFinite(item);
    if (depth >= 100 || typeof item !== 'object' || seen.has(item)) return false;
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype) return false;
    const keys = Reflect.ownKeys(item);
    if (Array.isArray(item)) {
      if (keys.length !== item.length + 1 || keys.some(key => key !== 'length' &&
          (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length))) return false;
    } else if (keys.some(key => typeof key !== 'string')) return false;
    seen.add(item);
    const valid = keys.every(key => {
      if (key === 'length') return true;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      return !!descriptor && descriptor.enumerable && 'value' in descriptor && visit(descriptor.value, depth + 1);
    });
    seen.delete(item);
    return valid;
  };
  return visit(value, 0);
}
