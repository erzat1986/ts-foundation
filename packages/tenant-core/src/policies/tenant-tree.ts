import { TenantError } from '../model/error.js';
// 深度按节点数计：根为1。输入为父节点至根的完整祖先链。
export function assertCreateUnder(id: string, ancestors: readonly string[], maxDepth: number): void {
  if (!id || new Set(ancestors).size !== ancestors.length || ancestors.includes(id)) throw new TenantError('INVALID_TREE');
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || ancestors.length + 1 > maxDepth) throw new TenantError('MAX_DEPTH');
}
