import { TenantError } from '../model/error.js';
// 深度按节点数计：根为1。输入为父节点至根的完整祖先链。
export function assertCreateUnder(id: string, ancestors: readonly string[], maxDepth: number): void {
  if (!validText(id)) throw new TenantError('INVALID_INPUT');
  const lineage = readLineage(ancestors);
  if (new Set(lineage).size !== lineage.length || lineage.includes(id)) throw new TenantError('INVALID_TREE');
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || lineage.length + 1 > maxDepth) throw new TenantError('MAX_DEPTH');
}

function readLineage(value: unknown): readonly string[] {
  try {
    if (!Array.isArray(value)) throw new TenantError('INVALID_INPUT');
    const lineage: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor) || !validText(descriptor.value)) {
        throw new TenantError('INVALID_INPUT');
      }
      lineage.push(descriptor.value);
    }
    return lineage;
  } catch (error) {
    if (error instanceof TenantError) throw error;
    throw new TenantError('INVALID_INPUT');
  }
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}
