/** 判断当前页节点是否落在已折叠祖先的子树中。 */
export function isHiddenByCollapsedAncestor(
  parentId: string | undefined,
  collapsedIds: ReadonlySet<string>,
  parentIdsById: ReadonlyMap<string, string | undefined>,
): boolean {
  const visited = new Set<string>();
  let ancestorId = parentId;
  while (ancestorId && !visited.has(ancestorId)) {
    if (collapsedIds.has(ancestorId)) return true;
    visited.add(ancestorId);
    ancestorId = parentIdsById.get(ancestorId);
  }
  return false;
}
