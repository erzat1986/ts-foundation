import { TenantError } from '@ts-foundation/tenant-core';
import type { Tenant, TenantRepository } from '@ts-foundation/tenant-core';
import type { QueryResult, QueryResultRow } from 'pg';
export type TransactionQuery = <R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) => Promise<QueryResult<R>>;
// 此键保留给当前数据库foundation控制面树；调用者不能传入自定义锁键。
const TREE_LOCK = [73001, 1] as const;
const columns = 'id, parent_id AS "parentId", name, local_state AS "localState", provisioning_state AS "provisioningState", isolation_mode AS "isolationMode", version';
export class PgTenantRepository implements TenantRepository {
  constructor(private readonly query: TransactionQuery) {}
  async get(id: string): Promise<Tenant | null> {
    const result = await this.query<Tenant>(`SELECT ${columns} FROM foundation.tenant WHERE id=$1`, [id]);
    return result.rows[0] ?? null;
  }
  async insert(tenant: Tenant): Promise<void> {
    await this.query('INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,$2,$3,$4,$5,$6,$7)', [tenant.id,tenant.parentId,tenant.name,tenant.localState,tenant.provisioningState,tenant.isolationMode,tenant.version]);
  }
  async updateVersioned(tenant: Tenant, expectedVersion: number): Promise<void> {
    if (tenant.version !== expectedVersion + 1) throw new TenantError('VERSION_CONFLICT');
    const result = await this.query('UPDATE foundation.tenant SET name=$1,local_state=$2,provisioning_state=$3,isolation_mode=$4,version=$5 WHERE id=$6 AND version=$7', [tenant.name,tenant.localState,tenant.provisioningState,tenant.isolationMode,tenant.version,tenant.id,expectedVersion]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }
  async lockTree(): Promise<void> {
    // 固定控制面锁，不接受请求提供的锁键。
    await this.query('SELECT pg_advisory_xact_lock($1,$2)', [...TREE_LOCK]);
  }
  async listAncestors(id: string): Promise<readonly Tenant[]> {
    return this.listTree(id, 'ancestors', false);
  }
  async listTree(id: string, relation: 'ancestors' | 'descendants' | 'children', includeSelf: boolean): Promise<readonly Tenant[]> {
    if (!['ancestors','descendants','children'].includes(relation)) throw new TenantError('INVALID_INPUT');
    const ancestor = relation === 'ancestors';
    const selected = ancestor ? 'ancestor_id' : 'descendant_id';
    const filter = ancestor ? 'descendant_id' : 'ancestor_id';
    const maxDepth = relation === 'children' ? 1 : 2147483647;
    const qualified = columns.split(', ').map(c => 't.'+c).join(', ');
    const result = await this.query<Tenant>(`SELECT ${qualified} FROM foundation.tenant t JOIN foundation.tenant_closure c ON t.id=c.${selected} WHERE c.${filter}=$1 AND c.depth BETWEEN $2 AND $3 ORDER BY c.depth,t.id`, [id,includeSelf ? 0 : 1,maxDepth]);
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
}
