import type { Tenant, TenantRepository } from '@ts-foundation/tenant-core';
import type { QueryResult, QueryResultRow } from 'pg';
export type TransactionQuery = <R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) => Promise<QueryResult<R>>;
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
    if (tenant.version !== expectedVersion + 1) throw new Error('VERSION_CONFLICT');
    const result = await this.query('UPDATE foundation.tenant SET name=$1,local_state=$2,provisioning_state=$3,isolation_mode=$4,version=$5 WHERE id=$6 AND version=$7', [tenant.name,tenant.localState,tenant.provisioningState,tenant.isolationMode,tenant.version,tenant.id,expectedVersion]);
    if (result.rowCount !== 1) throw new Error('VERSION_CONFLICT');
  }
  async lockTree(): Promise<void> {
    // 固定控制面锁，不接受请求提供的锁键。
    await this.query('SELECT pg_advisory_xact_lock(73001,1)');
  }
  async listAncestors(id: string): Promise<readonly Tenant[]> {
    const result = await this.query<Tenant>(`SELECT ${columns.split(', ').map(c => 't.'+c).join(', ')} FROM foundation.tenant t JOIN foundation.tenant_closure c ON t.id=c.ancestor_id WHERE c.descendant_id=$1 AND c.depth>0 ORDER BY c.depth ASC`, [id]);
    return result.rows;
  }
}
