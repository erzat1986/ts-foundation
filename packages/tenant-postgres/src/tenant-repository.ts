import { TenantError } from '@ts-foundation/tenant-core';
import type { Tenant, TenantReadView, TenantTreeReadView, TenantRepository, TenantClosureDelta, TenantTreePagePosition } from '@ts-foundation/tenant-core';
import type { QueryResult, QueryResultRow } from 'pg';
export type TransactionQuery = <R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) => Promise<QueryResult<R>>;
import { TREE_LOCK } from './tree-lock.js';
import { MAX_TENANT_MOVE_CANDIDATE_EDGES, MAX_TENANT_MOVE_DEPTH, MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES, MAX_TENANT_MOVE_NODES } from '@ts-foundation/tenant-core';
const UNBOUNDED_TENANT_DEPTH = 2_147_483_647; // 仅用于普通树读取；迁移执行使用固定64层边界。
const columns = 'id, parent_id AS "parentId", name, description, order_key AS "orderKey", local_state AS "localState", provisioning_state AS "provisioningState", isolation_mode AS "isolationMode", version';
const effectiveActiveColumn = `(NOT EXISTS (SELECT 1 FROM foundation.tenant_closure ec JOIN foundation.tenant et ON et.id=ec.ancestor_id WHERE ec.descendant_id=t.id AND (et.local_state <> 'ACTIVE' OR et.provisioning_state <> 'READY'))) AS "effectiveActive"`;
const blockingAncestorColumn = `(SELECT bc.ancestor_id FROM foundation.tenant_closure bc JOIN foundation.tenant bt ON bt.id=bc.ancestor_id WHERE bc.descendant_id=t.id AND bc.depth > 0 AND (bt.local_state <> 'ACTIVE' OR bt.provisioning_state <> 'READY') ORDER BY bc.depth ASC LIMIT 1) AS "blockingAncestorId"`;
export class PgTenantRepository implements TenantRepository {
  constructor(private readonly query: TransactionQuery) {}
  async get(id: string): Promise<Tenant | null> {
    const result = await this.query<Tenant>(`SELECT ${columns} FROM foundation.tenant WHERE id=$1`, [id]);
    return result.rows[0] ?? null;
  }
  async getReadView(id: string): Promise<TenantReadView | null> {
    const result = await this.query<TenantReadView>(`SELECT ${columns.split(', ').map(column => 't.' + column).join(', ')}, ${effectiveActiveColumn}, ${blockingAncestorColumn}, NOT EXISTS (SELECT 1 FROM foundation.tenant_closure lc WHERE lc.ancestor_id=t.id AND lc.depth=1) AS leaf FROM foundation.tenant t WHERE t.id=$1`, [id]);
    return result.rows[0] ?? null;
  }
  async listManaged(subjectId: string, action: string, afterTenantId: string | null, limit: number, filters: {
    readonly search?: string; readonly localState?: Tenant['localState'];
    readonly provisioningState?: Tenant['provisioningState']; readonly isolationMode?: Tenant['isolationMode'];
  } = {}): Promise<readonly TenantReadView[]> {
    if (typeof subjectId !== 'string' || !subjectId || typeof action !== 'string' || !action ||
        afterTenantId !== null && (typeof afterTenantId !== 'string' || !afterTenantId || afterTenantId.length > 256) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 101) throw new TenantError('INVALID_INPUT');
    const result = await this.query<TenantReadView>(`
      SELECT ${columns.split(', ').map(column => 't.' + column).join(', ')}, ${effectiveActiveColumn}, ${blockingAncestorColumn},
        NOT EXISTS (SELECT 1 FROM foundation.tenant_closure lc WHERE lc.ancestor_id=t.id AND lc.depth=1) AS leaf
      FROM foundation.tenant t
      WHERE ($3::text IS NULL OR t.id > $3)
        AND ($5::text IS NULL OR position(lower($5) in lower(t.name)) > 0 OR position(lower($5) in lower(t.id)) > 0)
        AND ($6::text IS NULL OR t.local_state=$6)
        AND ($7::text IS NULL OR t.provisioning_state=$7)
        AND ($8::text IS NULL OR t.isolation_mode=$8)
        AND EXISTS (
          SELECT 1 FROM foundation.administrator a
          WHERE a.subject_id=$1 AND a.state='ACTIVE'
            AND (a.actions @> ARRAY[$2]::text[] OR a.actions @> ARRAY['*']::text[])
            AND (a.scope_type='PLATFORM' OR EXISTS (
              SELECT 1 FROM foundation.tenant_closure c
              WHERE c.ancestor_id=a.scope_tenant_id AND c.descendant_id=t.id
            ))
        )
      ORDER BY t.id
      LIMIT $4`, [subjectId,action,afterTenantId,limit,filters.search ?? null,filters.localState ?? null,filters.provisioningState ?? null,filters.isolationMode ?? null]);
    return result.rows;
  }
  async insert(tenant: Tenant): Promise<void> {
    await this.lockTree();
    try {
      await this.query('INSERT INTO foundation.tenant(id,parent_id,name,description,order_key,local_state,provisioning_state,isolation_mode,version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [tenant.id,tenant.parentId,tenant.name,tenant.description ?? '',tenant.orderKey ?? tenant.name,tenant.localState,tenant.provisioningState,tenant.isolationMode,tenant.version]);
    } catch (error) {
      // 将数据库约束映射为稳定的领域错误，避免把原始PG错误泄漏为未知服务错误。
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
        throw new TenantError('CONFLICT');
      }
      throw error;
    }
  }
  async updateVersioned(tenant: Tenant, expectedVersion: number): Promise<void> {
    if (tenant.version !== expectedVersion + 1) throw new TenantError('VERSION_CONFLICT');
    await this.lockTree();
    const result = await this.query('UPDATE foundation.tenant SET name=$1,description=$2,order_key=$3,local_state=$4,provisioning_state=$5,isolation_mode=$6,version=$7 WHERE id=$8 AND version=$9', [tenant.name,tenant.description ?? '',tenant.orderKey ?? tenant.name,tenant.localState,tenant.provisioningState,tenant.isolationMode,tenant.version,tenant.id,expectedVersion]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }
  async lockTree(): Promise<void> {
    // 固定控制面锁，不接受请求提供的锁键。
    await this.query('SELECT pg_advisory_xact_lock($1,$2)', [...TREE_LOCK]);
  }
  async lockTreeShared(): Promise<void> {
    // 阻止授权判定与层级读取之间发生树结构变更，同时允许并发读取。
    await this.query('SELECT pg_advisory_xact_lock_shared($1,$2)', [...TREE_LOCK]);
  }
  async getTreeVersion(): Promise<number> {
    const result = await this.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton');
    if (!result.rows[0]) throw new TenantError('INVALID_TREE');
    return result.rows[0].version;
  }
  async incrementTreeVersion(): Promise<number> {
    const result = await this.query<{ version: number }>('UPDATE foundation.tree_version SET version=version+1 WHERE singleton RETURNING version');
    if (result.rowCount !== 1 || !Number.isSafeInteger(result.rows[0]?.version)) throw new TenantError('INVALID_TREE');
    return result.rows[0]!.version;
  }
  async listAncestors(id: string, maxDepth: number): Promise<readonly Tenant[]> {
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_TENANT_MOVE_DEPTH) throw new TenantError('INVALID_INPUT');
    const ancestors = await this.listTreePage(id, 'ancestors', false, null, maxDepth + 1);
    if (ancestors.length > maxDepth) throw new TenantError('MAX_DEPTH');
    return ancestors;
  }
  async getValidatedSubtree(id: string, maxDepth: number, maxNodes = MAX_TENANT_MOVE_NODES): Promise<readonly { readonly id: string; readonly parentId: string | null; readonly relativeDepth: number }[]> {
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_TENANT_MOVE_DEPTH ||
        !Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > MAX_TENANT_MOVE_NODES) throw new TenantError('INVALID_INPUT');
    const root = await this.query<{ id: string }>('SELECT id FROM foundation.tenant WHERE id=$1', [id]);
    if (root.rowCount === 0) throw new TenantError('NOT_FOUND');
    // 复合索引同时满足范围过滤与排序；先物化至多 maxNodes+1 条闭包边，再做主键点查。
    const subtree = await this.query<{ id: string | null; closure_id: string; parent_id: string | null; depth: number }>(`
      WITH bounded AS MATERIALIZED (
        SELECT descendant_id,depth FROM foundation.tenant_closure
        WHERE ancestor_id=$1 AND depth <= $3 ORDER BY depth,descendant_id LIMIT $2
      )
      SELECT tenant.id, bounded.descendant_id AS closure_id, tenant.parent_id, bounded.depth
      FROM bounded LEFT JOIN foundation.tenant tenant ON tenant.id=bounded.descendant_id
      ORDER BY bounded.depth,bounded.descendant_id`, [id,maxNodes + 1,maxDepth]);
    const nodes = subtree.rows;
    const byId = new Map<string, typeof nodes[number]>();
    for (const node of nodes) {
      if (!node.id || node.id !== node.closure_id || byId.has(node.closure_id) || !Number.isSafeInteger(node.depth) || node.depth < 0) {
        throw new TenantError('INVALID_TREE');
      }
      byId.set(node.id, node);
    }
    const rootNode = byId.get(id);
    if (!rootNode || rootNode.depth !== 0 || rootNode.parent_id !== null && byId.has(rootNode.parent_id)) throw new TenantError('INVALID_TREE');
    for (const node of nodes) {
      if (node.id === id) continue;
      const parent = node.parent_id === null ? undefined : byId.get(node.parent_id);
      if (!parent || parent.depth !== node.depth - 1) throw new TenantError('INVALID_TREE');
    }
    // 先判断超限：此时已确认 sentinel 行确实沿 parent_id 链属于该子树。
    if (nodes.length > maxNodes) throw new TenantError('MOVE_LIMIT_EXCEEDED');
    const depthOverflow = await this.query<{ id: string }>(`
      SELECT child.id FROM unnest($1::text[], $2::integer[]) AS parent(id,depth)
      JOIN foundation.tenant child ON child.parent_id=parent.id
      WHERE parent.depth=$3 LIMIT 1`, [[...byId.keys()], nodes.map(node => node.depth), maxDepth]);
    if (depthOverflow.rows.length > 0) throw new TenantError('MAX_DEPTH');
    // 对不超过上限的树，反查所有已枚举节点的直接子级，发现闭包表漏边；结果至多 maxNodes+1 行。
    const missingChild = await this.query<{ id: string }>(`
      SELECT child.id FROM unnest($1::text[]) AS parent(id)
      JOIN foundation.tenant child ON child.parent_id=parent.id
      WHERE NOT (child.id=ANY($1::text[])) LIMIT 1`, [[...byId.keys()]]);
    if (missingChild.rows.length > 0) throw new TenantError('INVALID_TREE');
    return nodes.map(node => ({ id: node.id!, parentId: node.parent_id, relativeDepth: node.depth }));
  }
  async listTreePage(id: string, relation: 'ancestors' | 'descendants' | 'children', includeSelf: boolean,
    after: TenantTreePagePosition | null, limit: number): Promise<readonly TenantTreeReadView[]> {
    if (typeof id !== 'string' || !id || !['ancestors', 'descendants', 'children'].includes(relation) || typeof includeSelf !== 'boolean' ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 101 || after !== null &&
        (!after || typeof after.id !== 'string' || !after.id || after.id.length > 200 || !Number.isSafeInteger(after.depth) ||
          after.depth < 0 || after.depth > UNBOUNDED_TENANT_DEPTH)) {
      throw new TenantError('INVALID_INPUT');
    }
    const ancestor = relation === 'ancestors';
    const selected = ancestor ? 'ancestor_id' : 'descendant_id';
    const filter = ancestor ? 'descendant_id' : 'ancestor_id';
    const minDepth = includeSelf ? 0 : 1;
    const maxDepth = relation === 'children' ? 1 : UNBOUNDED_TENANT_DEPTH;
    let afterDepth: number | null = null;
    if (after !== null) {
      const cursor = await this.query<{ depth: number }>(`
        SELECT c.depth FROM foundation.tenant_closure c
        WHERE c.${filter}=$1 AND c.${selected}=$2 AND c.depth BETWEEN $3 AND $4 AND c.depth=$5`,
      [id, after.id, minDepth, maxDepth, after.depth]);
      if (!cursor.rows[0]) throw new TenantError('INVALID_INPUT');
      afterDepth = cursor.rows[0].depth;
    }
    const qualified = columns.split(', ').map(column => 't.' + column).join(', ');
    const result = await this.query<TenantTreeReadView>(`
      SELECT ${qualified}, ${effectiveActiveColumn}, ${blockingAncestorColumn}, c.depth AS depth,
        NOT EXISTS (SELECT 1 FROM foundation.tenant_closure lc WHERE lc.ancestor_id=t.id AND lc.depth=1) AS leaf
      FROM foundation.tenant t
      JOIN foundation.tenant_closure c ON t.id=c.${selected}
      WHERE c.${filter}=$1 AND c.depth BETWEEN $4 AND $5
        AND ($2::int IS NULL OR (c.depth,t.id) > ($2::int,$3::text))
      ORDER BY c.depth,t.id LIMIT $6`,
    [id, afterDepth, after?.id ?? null, minDepth, maxDepth, limit]);
    return result.rows;
  }
  async insertClosure(id: string, parentId: string | null, ancestorIds: readonly string[]): Promise<void> {
    await this.lockTree();
    if (parentId === null && ancestorIds.length !== 0) throw new TenantError('INVALID_TREE');
    if (parentId !== null) {
      const stored = await this.query<{ ancestor_id: string; depth: number }>('SELECT ancestor_id,depth FROM foundation.tenant_closure WHERE descendant_id=$1 ORDER BY depth', [parentId]);
      if (ancestorIds[0] !== parentId || stored.rows.length !== ancestorIds.length || stored.rows.some((row,i) => row.ancestor_id !== ancestorIds[i] || row.depth !== i)) throw new TenantError('INVALID_TREE');
    }
    await this.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) SELECT ancestor_id,$1,depth+1 FROM foundation.tenant_closure WHERE descendant_id=$2 UNION ALL SELECT $1,$1,0', [id,parentId]);
    await this.query('UPDATE foundation.tree_version SET version=version+1 WHERE singleton');
  }
  async rebuildClosure(maxDepth: number): Promise<number> {
    await this.lockTree();
    const result = await this.query<{ ancestor_id: string; descendant_id: string; depth: number; cycle: boolean; parent_id: string | null }>(`
      WITH RECURSIVE lineage AS (
        SELECT id AS ancestor_id,id AS descendant_id,parent_id,0 AS depth,ARRAY[id] AS path,false AS cycle FROM foundation.tenant
        UNION ALL
        SELECT t.id,c.descendant_id,t.parent_id,c.depth+1,c.path||t.id,t.id=ANY(c.path)
        FROM lineage c JOIN foundation.tenant t ON t.id=c.parent_id WHERE NOT c.cycle AND c.depth<$1
      ) SELECT ancestor_id,descendant_id,parent_id,depth,cycle FROM lineage`, [maxDepth]);
    if (result.rows.some(row => row.cycle)) throw new TenantError('INVALID_TREE');
    if (result.rows.some(row => row.depth >= maxDepth)) throw new TenantError('MAX_DEPTH');
    await this.query('DELETE FROM foundation.tenant_closure');
    await this.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) SELECT * FROM unnest($1::text[],$2::text[],$3::integer[])', [result.rows.map(x => x.ancestor_id),result.rows.map(x => x.descendant_id),result.rows.map(x => x.depth)]);
    const version = await this.query<{ version: number }>('UPDATE foundation.tree_version SET version=version+1 WHERE singleton RETURNING version');
    return version.rows[0]!.version;
  }
  async moveSubtree(sourceId: string, expectedParentId: string, newParentId: string, expectedTenantVersion: number,
    expectedTargetVersion: number, expectedTreeVersion: number, expectedMovedTenantIds: readonly string[],
    expectedGrantVersions: readonly { readonly id: string; readonly version: number }[], evaluatedAt: string,
    closureDelta: TenantClosureDelta): Promise<number> {
    const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.trim() === value;
    const validEdges = (value: unknown): value is readonly { readonly ancestorId: string; readonly descendantId: string; readonly depth: number }[] =>
      Array.isArray(value) && value.every(edge => !!edge && typeof edge === 'object' && validId(edge.ancestorId) && validId(edge.descendantId) && Number.isSafeInteger(edge.depth) && edge.depth >= 0);
    if (!validId(sourceId) || !validId(expectedParentId) || !validId(newParentId) || newParentId === expectedParentId ||
      !Number.isSafeInteger(expectedTenantVersion) || expectedTenantVersion < 1 || !Number.isSafeInteger(expectedTargetVersion) || expectedTargetVersion < 1 ||
      !Number.isSafeInteger(expectedTreeVersion) || expectedTreeVersion < 1 || !Array.isArray(expectedMovedTenantIds) || !expectedMovedTenantIds.length ||
      expectedMovedTenantIds.length > MAX_TENANT_MOVE_NODES || expectedMovedTenantIds.some(id => !validId(id)) ||
      new Set(expectedMovedTenantIds).size !== expectedMovedTenantIds.length || !expectedMovedTenantIds.includes(sourceId) ||
      !Array.isArray(expectedGrantVersions) || expectedGrantVersions.length > MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES ||
      expectedGrantVersions.some(grant => !grant || typeof grant !== 'object' || !validId(grant.id) || !Number.isSafeInteger(grant.version) || grant.version < 1) ||
      new Set(expectedGrantVersions.map(grant => grant.id)).size !== expectedGrantVersions.length ||
      !Number.isFinite(Date.parse(evaluatedAt)) || !closureDelta || typeof closureDelta !== 'object' ||
      !validEdges(closureDelta.remove) || !validEdges(closureDelta.add) || closureDelta.remove.length + closureDelta.add.length > MAX_TENANT_MOVE_CANDIDATE_EDGES) {
      throw new TenantError('INVALID_INPUT');
    }
    await this.lockTree();
    const tree = await this.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton FOR UPDATE');
    if (tree.rows[0]?.version !== expectedTreeVersion) throw new TenantError('VERSION_CONFLICT');
    const source = await this.query<{ version: number; parent_id: string | null }>('SELECT version,parent_id FROM foundation.tenant WHERE id=$1 FOR UPDATE', [sourceId]);
    if (!source.rows[0]) throw new TenantError('NOT_FOUND');
    if (source.rows[0].parent_id !== expectedParentId || source.rows[0].version !== expectedTenantVersion) throw new TenantError('VERSION_CONFLICT');
    const subtree = await this.getValidatedSubtree(sourceId, MAX_TENANT_MOVE_DEPTH, expectedMovedTenantIds.length);
    const orderedExpectedSubtree = [...expectedMovedTenantIds].sort();
    if (subtree.length !== orderedExpectedSubtree.length || subtree.map(node => node.id).sort().some((id, index) => id !== orderedExpectedSubtree[index])) throw new TenantError('VERSION_CONFLICT');
    const subtreeIds = new Set(subtree.map(node => node.id));
    if (subtreeIds.has(newParentId)) throw new TenantError('INVALID_TREE');
    const oldAncestors = await this.query<{ id: string; depth: number }>('SELECT ancestor_id AS id,depth FROM foundation.tenant_closure WHERE descendant_id=$1 AND ancestor_id<>$1 ORDER BY depth', [sourceId]);
    const newAncestors = await this.query<{ id: string; depth: number }>('SELECT ancestor_id AS id,depth FROM foundation.tenant_closure WHERE descendant_id=$1 ORDER BY depth', [newParentId]);
    if (!oldAncestors.rows.some(row => row.id === expectedParentId) || !newAncestors.rows.some(row => row.id === newParentId)) throw new TenantError('INVALID_TREE');
    const currentGrants = await this.query<{ id: string; version: number }>("SELECT id,version FROM foundation.access_grant WHERE state='ACTIVE' AND include_descendants AND valid_from<=$2 AND expires_at>$2 AND target_tenant_id=ANY($1::text[]) ORDER BY id FOR SHARE", [[...new Set([...oldAncestors.rows, ...newAncestors.rows].map(row => row.id))], evaluatedAt]);
    const expectedGrants = [...expectedGrantVersions].sort((left, right) => left.id.localeCompare(right.id));
    if (currentGrants.rows.length !== expectedGrants.length || currentGrants.rows.some((grant, index) => grant.id !== expectedGrants[index]?.id || grant.version !== expectedGrants[index]?.version)) throw new TenantError('VERSION_CONFLICT');
    const oldEdges = new Map<string, TenantClosureDelta['remove'][number]>();
    const newEdges = new Map<string, TenantClosureDelta['add'][number]>();
    for (const ancestor of oldAncestors.rows) for (const node of subtree) {
      const edge = { ancestorId: ancestor.id, descendantId: node.id, depth: ancestor.depth + node.relativeDepth };
      oldEdges.set(`${edge.ancestorId}\0${edge.descendantId}`, edge);
    }
    for (const ancestor of newAncestors.rows) for (const node of subtree) {
      const edge = { ancestorId: ancestor.id, descendantId: node.id, depth: ancestor.depth + 1 + node.relativeDepth };
      newEdges.set(`${edge.ancestorId}\0${edge.descendantId}`, edge);
    }
    // 深度按路径节点数计，最大路径长度为64，因此最深闭包边为63。
    if ([...newEdges.values()].some(edge => edge.depth >= MAX_TENANT_MOVE_DEPTH)) throw new TenantError('MAX_DEPTH');
    const sameEdge = (left: TenantClosureDelta['remove'][number], right: TenantClosureDelta['add'][number] | undefined) =>
      left.ancestorId === right?.ancestorId && left.descendantId === right.descendantId && left.depth === right.depth;
    const edgeOrder = (left: TenantClosureDelta['remove'][number], right: TenantClosureDelta['remove'][number]) =>
      left.ancestorId.localeCompare(right.ancestorId) || left.descendantId.localeCompare(right.descendantId) || left.depth - right.depth;
    const expectedDelta: TenantClosureDelta = {
      remove: [...oldEdges].filter(([key, edge]) => !sameEdge(edge, newEdges.get(key))).map(([, edge]) => edge).sort(edgeOrder),
      add: [...newEdges].filter(([key, edge]) => !sameEdge(edge, oldEdges.get(key))).map(([, edge]) => edge).sort(edgeOrder),
    };
    const sameEdges = (actual: readonly TenantClosureDelta['remove'][number][], expected: readonly TenantClosureDelta['remove'][number][]) =>
      actual.length === expected.length && [...actual].sort(edgeOrder).every((edge, index) => sameEdge(edge, expected[index]));
    if (!sameEdges(closureDelta.remove, expectedDelta.remove) || !sameEdges(closureDelta.add, expectedDelta.add)) throw new TenantError('INVALID_TREE');
    const ids = [...new Set([sourceId, newParentId, ...subtree.map(node => node.id), ...oldAncestors.rows.map(row => row.id), ...newAncestors.rows.map(row => row.id)])];
    const locked = await this.query<{ id: string; version: number }>('SELECT id,version FROM foundation.tenant WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE', [ids]);
    if (locked.rows.length !== ids.length) throw new TenantError('INVALID_TREE');
    if (locked.rows.find(row => row.id === newParentId)?.version !== expectedTargetVersion) throw new TenantError('VERSION_CONFLICT');
    const changed = await this.query('UPDATE foundation.tenant SET parent_id=$1,version=version+1 WHERE id=$2 AND parent_id=$3 AND version=$4', [newParentId,sourceId,expectedParentId,expectedTenantVersion]);
    if (changed.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    if (expectedDelta.remove.length) {
      const removed = await this.query('DELETE FROM foundation.tenant_closure c USING unnest($1::text[],$2::text[]) AS d(ancestor_id,descendant_id) WHERE c.ancestor_id=d.ancestor_id AND c.descendant_id=d.descendant_id', [expectedDelta.remove.map(edge => edge.ancestorId),expectedDelta.remove.map(edge => edge.descendantId)]);
      if (removed.rowCount !== expectedDelta.remove.length) throw new TenantError('INVALID_TREE');
    }
    if (expectedDelta.add.length) {
      const inserted = await this.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) SELECT * FROM unnest($1::text[],$2::text[],$3::integer[])', [expectedDelta.add.map(edge => edge.ancestorId),expectedDelta.add.map(edge => edge.descendantId),expectedDelta.add.map(edge => edge.depth)]);
      if (inserted.rowCount !== expectedDelta.add.length) throw new TenantError('INVALID_TREE');
    }
    const closureInvariant = await this.query<{ cycle: boolean; missing_edge: boolean; extra_edge: boolean }>(`
      WITH RECURSIVE lineage(descendant_id,ancestor_id,depth,path,cycle) AS (
        SELECT id,id,0,ARRAY[id],false FROM unnest($1::text[]) AS moved(id)
        UNION ALL
        SELECT lineage.descendant_id,current.parent_id,lineage.depth+1,lineage.path||current.parent_id,current.parent_id=ANY(lineage.path)
        FROM lineage JOIN foundation.tenant current ON current.id=lineage.ancestor_id
        WHERE current.parent_id IS NOT NULL AND NOT lineage.cycle
      ), expected AS (
        SELECT ancestor_id,descendant_id,depth FROM lineage WHERE ancestor_id IS NOT NULL AND NOT cycle
      ), actual AS (
        SELECT ancestor_id,descendant_id,depth FROM foundation.tenant_closure WHERE descendant_id=ANY($1::text[])
      )
      SELECT EXISTS(SELECT 1 FROM lineage WHERE cycle) AS cycle,
        EXISTS(SELECT ancestor_id,descendant_id,depth FROM expected EXCEPT SELECT ancestor_id,descendant_id,depth FROM actual) AS missing_edge,
        EXISTS(SELECT ancestor_id,descendant_id,depth FROM actual EXCEPT SELECT ancestor_id,descendant_id,depth FROM expected) AS extra_edge`, [expectedMovedTenantIds]);
    if (closureInvariant.rows[0]?.cycle || closureInvariant.rows[0]?.missing_edge || closureInvariant.rows[0]?.extra_edge) throw new TenantError('INVALID_TREE');
    const next = await this.query<{ version: number }>('UPDATE foundation.tree_version SET version=version+1 WHERE singleton AND version=$1 RETURNING version', [expectedTreeVersion]);
    if (next.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    return next.rows[0]!.version;
  }
}
