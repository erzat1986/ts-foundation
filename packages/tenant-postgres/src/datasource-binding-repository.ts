import { normalizePoolPolicy, TenantError } from '@ts-foundation/tenant-core';
import type { DatasourceBinding, DatasourceBindingPagePosition, DatasourceBindingRepository, PoolPolicy } from '@ts-foundation/tenant-core';
import type { QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';

interface BindingRow extends QueryResultRow {
  id: string; tenant_id: string; module_id: string; alias: string; source_id: string | null; fallback_order: DatasourceBinding['fallbackOrder'];
  is_default: boolean; build_state: number | null; state: DatasourceBinding['state']; version: number | string; pool_policy_override: PoolPolicy | null;
  matched_rule?: DatasourceBinding['matchedRule'] | null;
}
const columns = 'id,tenant_id,module_id,alias,source_id,fallback_order,is_default,build_state,state,version,pool_policy_override';
const pageColumns = 'b.id,b.tenant_id,b.module_id,b.alias,b.source_id,b.fallback_order,b.is_default,b.build_state,b.state,b.version,b.pool_policy_override,r.matched_rule';

export class PgDatasourceBindingRepository implements DatasourceBindingRepository {
  constructor(private readonly query: TransactionQuery) {}

  async getByTenantAndId(tenantId: string, id: string): Promise<DatasourceBinding | null> {
    const result = await this.query<BindingRow>(`SELECT ${columns} FROM foundation.datasource_binding WHERE tenant_id=$1 AND id=$2`, [valid(tenantId), valid(id)]);
    return result.rows[0] ? mapBinding(result.rows[0]) : null;
  }

  async getExact(tenantId: string, moduleId: string, alias: string): Promise<DatasourceBinding | null> {
    const result = await this.query<BindingRow>(`SELECT ${columns} FROM foundation.datasource_binding WHERE tenant_id=$1 AND module_id=$2 AND alias=$3`,
      [valid(tenantId), valid(moduleId), valid(alias)]);
    return result.rows[0] ? mapBinding(result.rows[0]) : null;
  }

  async listByTenant(tenantId: string): Promise<readonly DatasourceBinding[]> {
    const result = await this.query<BindingRow>(`SELECT ${columns} FROM foundation.datasource_binding WHERE tenant_id=$1 ORDER BY module_id,alias,id LIMIT 10001`, [valid(tenantId)]);
    if (result.rows.length > 10_000) throw new TenantError('TREE_LIMIT_EXCEEDED');
    return result.rows.map(mapBinding);
  }

  async listByTenantPage(tenantId: string, limit: number, after: DatasourceBindingPagePosition | null): Promise<readonly DatasourceBinding[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101 || after !== null &&
        (!valid(after.moduleId) || !valid(after.alias) || !valid(after.id))) throw new TenantError('INVALID_INPUT');
    const result = await this.query<BindingRow>(`SELECT ${pageColumns} FROM foundation.datasource_binding b
      LEFT JOIN foundation.data_route r ON r.binding_id=b.id AND r.binding_version=b.version
      WHERE b.tenant_id=$1 AND b.state<>'DELETED'
        AND ($2::text IS NULL OR (b.module_id COLLATE "C",b.alias COLLATE "C",b.id COLLATE "C")>
          ($2::text COLLATE "C",$3::text COLLATE "C",$4::text COLLATE "C"))
      ORDER BY b.module_id COLLATE "C",b.alias COLLATE "C",b.id COLLATE "C" LIMIT $5`,
      [valid(tenantId),after?.moduleId ?? null,after?.alias ?? null,after?.id ?? null,limit]);
    return result.rows.map(mapBinding);
  }

  async listFallbackCandidates(tenantId: string, moduleId: string, alias: string): Promise<readonly DatasourceBinding[]> {
    const result = await this.query<BindingRow>(`SELECT ${columns} FROM foundation.datasource_binding
      WHERE tenant_id=$1 AND module_id<>$2 AND alias=$3 AND state='ACTIVE' AND is_default
      ORDER BY tenant_id,module_id,id LIMIT 10001`, [valid(tenantId), valid(moduleId), valid(alias)]);
    if (result.rows.length > 10_000) throw new TenantError('TREE_LIMIT_EXCEEDED');
    return result.rows.map(mapBinding);
  }

  async insert(binding: DatasourceBinding): Promise<void> {
    try {
      await this.query(`INSERT INTO foundation.datasource_binding(${columns}) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`, values(binding));
    } catch (error) { translateConstraint(error); }
  }

  async updateVersioned(binding: DatasourceBinding, expectedVersion: number): Promise<void> {
    const row = values(binding);
    try {
      const result = await this.query(`UPDATE foundation.datasource_binding SET tenant_id=$2,module_id=$3,alias=$4,source_id=$5,fallback_order=$6,
        is_default=$7,build_state=$8,state=$9,version=$10,pool_policy_override=$11::jsonb WHERE id=$1 AND tenant_id=$2 AND version=$12`, [...row, expectedVersion]);
      if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    } catch (error) { translateConstraint(error); }
  }

  async disableVersioned(tenantId: string, id: string, expectedVersion: number): Promise<DatasourceBinding> {
    const result = await this.query<BindingRow>(`UPDATE foundation.datasource_binding SET state='INACTIVE',version=version+1
      WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE' AND version=$3 RETURNING ${columns}`, [valid(tenantId), valid(id), expectedVersion]);
    if (result.rows[0]) return mapBinding(result.rows[0]);
    const current = await this.getByTenantAndId(tenantId, id);
    if (!current || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
    throw new TenantError('VERSION_CONFLICT');
  }

}

function values(binding: DatasourceBinding): unknown[] {
  return [valid(binding.id), valid(binding.tenantId), valid(binding.moduleId), valid(binding.alias), binding.sourceId, binding.fallbackOrder,
    binding.isDefault, binding.buildState, binding.state, binding.version,
    binding.poolPolicyOverride === undefined ? null : JSON.stringify(binding.poolPolicyOverride)];
}

function mapBinding(row: BindingRow): DatasourceBinding {
  const version = typeof row.version === 'string' && /^\d+$/.test(row.version) ? Number(row.version) : row.version;
  if (!Number.isSafeInteger(version) || Number(version) < 1 || typeof row.is_default !== 'boolean' ||
      !validBuildState(row.build_state) ||
      row.state !== 'ACTIVE' && row.state !== 'INACTIVE' && row.state !== 'DELETED' ||
      row.fallback_order !== 'TENANT_FIRST' && row.fallback_order !== 'MODULE_FIRST') throw new TenantError('INVALID_TREE');
  let poolPolicyOverride: PoolPolicy | undefined;
  try {
    if (row.pool_policy_override !== null) poolPolicyOverride = normalizePoolPolicy(row.pool_policy_override);
  } catch { throw new TenantError('INVALID_TREE'); }
  if (row.matched_rule != null && !['EXACT', 'TENANT_DEFAULT', 'MODULE_DEFAULT'].includes(row.matched_rule)) {
    throw new TenantError('INVALID_TREE');
  }
  return {
    id: row.id, tenantId: row.tenant_id, moduleId: row.module_id, alias: row.alias, sourceId: row.source_id,
    fallbackOrder: row.fallback_order, isDefault: row.is_default, buildState: row.build_state, state: row.state, version: Number(version),
    ...(row.matched_rule == null ? {} : { matchedRule: row.matched_rule }),
    ...(poolPolicyOverride === undefined ? {} : { poolPolicyOverride }),
  };
}

function valid(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value.trim() !== value) throw new TenantError('INVALID_INPUT');
  return value;
}

function validBuildState(value: unknown): value is number | null {
  return value === null || Number.isInteger(value) && Number(value) >= -2_147_483_648 && Number(value) <= 2_147_483_647;
}

function translateConstraint(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && ['23505','23503','23514','23502','22P02'].includes(String(error.code))) {
    throw new TenantError('INVALID_TREE');
  }
  throw error;
}
