import { TenantError } from '../model/error.js';

export const MAX_TENANT_MOVE_NODES = 10_000;
export const MAX_TENANT_MOVE_CANDIDATE_EDGES = 200_000;
export const MAX_TENANT_MOVE_DEPTH = 64;

export interface SubtreeMoveInput {
  readonly sourceId: string;
  readonly newParentId: string;
  /** 父节点到根节点，按由近及远排列。 */
  readonly oldParentAncestors: readonly { readonly id: string; readonly parentId: string | null }[];
  /** 新父节点到根节点，按由近及远排列，必须以 newParentId 开始。 */
  readonly newParentAncestors: readonly { readonly id: string; readonly parentId: string | null }[];
  /** 子树内节点相对 sourceId 的闭包深度；sourceId 深度必须为 0。 */
  readonly subtree: readonly { readonly id: string; readonly parentId: string | null; readonly relativeDepth: number }[];
  readonly maxDepth: number;
  readonly maxCandidateEdges?: number;
}

export interface ClosureEdge {
  readonly ancestorId: string;
  readonly descendantId: string;
  readonly depth: number;
}

export interface SubtreeMoveClosureDelta {
  readonly remove: readonly ClosureEdge[];
  readonly add: readonly ClosureEdge[];
}

// 只返回发生变化的子树边；数据库层可保留内部闭包和未变化的公共祖先边。
export function calculateSubtreeMoveClosureDelta(input: SubtreeMoveInput): SubtreeMoveClosureDelta {
  if (!input || typeof input !== 'object' || !Array.isArray(input.subtree) || input.subtree.some(node =>
    !node || typeof node !== 'object' || typeof node.id !== 'string' || !node.id ||
    (node.parentId !== null && typeof node.parentId !== 'string'))) throw new TenantError('INVALID_TREE');
  if (!Array.isArray(input.oldParentAncestors) || !Array.isArray(input.newParentAncestors) ||
    [...input.oldParentAncestors, ...input.newParentAncestors].some(node => !node || typeof node !== 'object' ||
      typeof node.id !== 'string' || !node.id || (node.parentId !== null && typeof node.parentId !== 'string'))) throw new TenantError('INVALID_TREE');
  if (input.subtree.length > MAX_TENANT_MOVE_NODES) throw new TenantError('MOVE_LIMIT_EXCEEDED');
  const nodes = input.subtree;
  const ids = nodes.map(node => node.id);
  const nodesById = new Map(nodes.map(node => [node.id, node]));
  const validLineage = (lineage: readonly { readonly id: string; readonly parentId: string | null }[]) =>
    lineage.length > 0 && new Set(lineage.map(item => item.id)).size === lineage.length &&
    lineage.every((item, index) => Boolean(item.id) && item.parentId === (lineage[index + 1]?.id ?? null));
  const source = nodes.find(node => node.id === input.sourceId);
  const maxCandidateEdges = input.maxCandidateEdges ?? MAX_TENANT_MOVE_CANDIDATE_EDGES;
  if (
    !input.sourceId || !input.newParentId || !validLineage(input.oldParentAncestors) ||
    !validLineage(input.newParentAncestors) || !nodes.length ||
    !Number.isSafeInteger(maxCandidateEdges) || maxCandidateEdges < 1 || maxCandidateEdges > MAX_TENANT_MOVE_CANDIDATE_EDGES ||
    new Set(ids).size !== ids.length || !source || source.relativeDepth !== 0 || source.parentId !== input.oldParentAncestors[0]?.id ||
    nodes.some(node => !node.id || !Number.isSafeInteger(node.relativeDepth) || node.relativeDepth < 0) ||
    nodes.filter(node => node.id !== input.sourceId).some(node => {
      const parent = node.parentId ? nodesById.get(node.parentId) : undefined;
      return !parent || node.relativeDepth !== parent.relativeDepth + 1;
    }) ||
    !Number.isSafeInteger(input.maxDepth) || input.maxDepth < 1 || input.maxDepth > MAX_TENANT_MOVE_DEPTH ||
    input.newParentAncestors[0]?.id !== input.newParentId ||
    input.oldParentAncestors.some(node => node.id === input.sourceId)
  ) throw new TenantError('INVALID_TREE');

  const subtreeIds = new Set(ids);
  if (subtreeIds.has(input.newParentId) || input.newParentAncestors.some(node => subtreeIds.has(node.id))) {
    throw new TenantError('INVALID_TREE');
  }
  if ((input.oldParentAncestors.length + input.newParentAncestors.length) * nodes.length > maxCandidateEdges) throw new TenantError('MOVE_LIMIT_EXCEEDED');
  const depths = new Set(nodes.map(node => node.relativeDepth));
  for (let depth = 0; depth <= Math.max(...depths); depth += 1) {
    if (!depths.has(depth)) throw new TenantError('INVALID_TREE');
  }
  if (input.newParentAncestors.length + 1 + Math.max(...nodes.map(node => node.relativeDepth)) > input.maxDepth) {
    throw new TenantError('MAX_DEPTH');
  }

  const edges = (ancestors: readonly { readonly id: string }[]): Map<string, ClosureEdge> => {
    const result = new Map<string, ClosureEdge>();
    ancestors.forEach((ancestor, index) => nodes.forEach(node => {
      const ancestorId = ancestor.id;
      const edge = { ancestorId, descendantId: node.id, depth: index + 1 + node.relativeDepth };
      result.set(`${edge.ancestorId}\0${edge.descendantId}`, edge);
    }));
    return result;
  };
  const oldEdges = edges(input.oldParentAncestors);
  const newEdges = edges(input.newParentAncestors);
  const same = (left: ClosureEdge, right: ClosureEdge) => left.depth === right.depth;
  const sort = (left: ClosureEdge, right: ClosureEdge) => compareText(left.ancestorId, right.ancestorId) || compareText(left.descendantId, right.descendantId);
  return {
    remove: [...oldEdges].filter(([key, edge]) => !newEdges.has(key) || !same(edge, newEdges.get(key)!)).map(([, edge]) => edge).sort(sort),
    add: [...newEdges].filter(([key, edge]) => !oldEdges.has(key) || !same(edge, oldEdges.get(key)!)).map(([, edge]) => edge).sort(sort),
  };
}

function compareText(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
