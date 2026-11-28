import { TenantError } from '@ts-foundation/tenant-core';
import type { ThirdMappingRepository, ThirdPartyTenantMapping } from '@ts-foundation/tenant-core';
import type { QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';

interface MappingRow extends QueryResultRow {
  readonly id: string; readonly tenant_id: string; readonly system_code: string; readonly system_name: string | null;
  readonly parameter_name: string | null; readonly external_tenant_id: string | null; readonly external_tenant_code: string | null;
  readonly external_tenant_name: string | null; readonly state: 'ACTIVE' | 'INACTIVE'; readonly version: number;
  readonly description: string | null; readonly secret_configured: boolean;
}
const columns = 'id,tenant_id,system_code,system_name,parameter_name,external_tenant_id,external_tenant_code,external_tenant_name,state,version,description,secret_configured';

export class PgThirdMappingRepository implements ThirdMappingRepository {
  constructor(private readonly query: TransactionQuery) {}
  async getById(id: string): Promise<ThirdPartyTenantMapping | null> {
    const result = await this.query<MappingRow>(`SELECT ${columns} FROM foundation.third_party_tenant_mapping WHERE id=$1`, [id]);
    return result.rows[0] ? mapMapping(result.rows[0]) : null;
  }
  async getByTenantAndSystemCode(tenantId: string, systemCode: string): Promise<ThirdPartyTenantMapping | null> {
    const result = await this.query<MappingRow>(`SELECT ${columns} FROM foundation.third_party_tenant_mapping WHERE tenant_id=$1 AND system_code=$2`, [tenantId,systemCode]);
    return result.rows[0] ? mapMapping(result.rows[0]) : null;
  }
  async listByTenant(tenantId: string): Promise<readonly ThirdPartyTenantMapping[]> {
    const result = await this.query<MappingRow>(`SELECT ${columns} FROM foundation.third_party_tenant_mapping WHERE tenant_id=$1 ORDER BY system_code COLLATE "C",id COLLATE "C"`, [tenantId]);
    return result.rows.map(mapMapping);
  }
  async listByTenantPage(tenantId: string, limit: number, afterSystemCode?: string): Promise<readonly ThirdPartyTenantMapping[]> {
    const result = await this.query<MappingRow>(`SELECT ${columns} FROM foundation.third_party_tenant_mapping
      WHERE tenant_id=$1 AND ($2::text IS NULL OR (system_code COLLATE "C")>($2::text COLLATE "C"))
      ORDER BY system_code COLLATE "C",id COLLATE "C" LIMIT $3`, [tenantId,afterSystemCode ?? null,limit]);
    return result.rows.map(mapMapping);
  }
  async listByTenantIds(tenantIds: readonly string[], systemCode: string): Promise<readonly ThirdPartyTenantMapping[]> {
    if (tenantIds.length === 0) return [];
    const result = await this.query<MappingRow>(`SELECT ${columns} FROM foundation.third_party_tenant_mapping WHERE tenant_id=ANY($1::text[]) AND system_code=$2`, [[...tenantIds],systemCode]);
    return result.rows.map(mapMapping);
  }

  async listEffectivePageCandidates(tenantIds: readonly string[], limit: number, afterSystemCode?: string) {
    const result = await this.query<MappingRow>(`WITH page_codes AS (
        SELECT system_code COLLATE "C" AS system_code FROM foundation.third_party_tenant_mapping
        WHERE tenant_id=ANY($1::text[]) AND state='ACTIVE'
          AND ($2::text IS NULL OR (system_code COLLATE "C")>($2::text COLLATE "C"))
        GROUP BY system_code COLLATE "C" ORDER BY system_code COLLATE "C" LIMIT $3
      )
      SELECT ${columns.split(',').map(column => `m.${column.trim()}`).join(',')}
      FROM foundation.third_party_tenant_mapping m
      JOIN page_codes p ON p.system_code COLLATE "C"=m.system_code COLLATE "C"
      WHERE m.tenant_id=ANY($1::text[])
      ORDER BY m.system_code COLLATE "C",array_position($1::text[],m.tenant_id)`, [tenantIds, afterSystemCode ?? null, limit]);
    const candidates = result.rows.map(mapMapping);
    return { systemCodes: [...new Set(candidates.map(row => row.systemCode))], candidates };
  }
  async insert(mapping: ThirdPartyTenantMapping): Promise<void> {
    if (mapping.version !== 1 || mapping.state !== 'ACTIVE') throw new TenantError('INVALID_INPUT');
    try {
      await this.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,system_name,parameter_name,external_tenant_id,external_tenant_code,external_tenant_name,state,version,description)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, values(mapping));
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505' &&
        'constraint' in error && error.constraint === 'third_party_tenant_mapping_tenant_id_system_code_key') throw new TenantError('INVALID_TREE');
      throw error;
    }
  }
  async updateVersioned(mapping: ThirdPartyTenantMapping, expectedVersion: number, expectedSystemCode = mapping.systemCode): Promise<void> {
    if (mapping.version !== expectedVersion + 1 || mapping.state !== 'ACTIVE') throw new TenantError('VERSION_CONFLICT');
    const result = await this.query(`UPDATE foundation.third_party_tenant_mapping SET system_name=$1,parameter_name=$2,external_tenant_id=$3,external_tenant_code=$4,external_tenant_name=$5,description=$6,version=$7,system_code=$11
      WHERE id=$8 AND tenant_id=$9 AND system_code=$10 AND state='ACTIVE' AND version=$12`, [mapping.systemName ?? null,mapping.parameterName ?? null,mapping.externalTenantId ?? null,
      mapping.externalTenantCode ?? null,mapping.externalTenantName ?? null,mapping.description ?? null,mapping.version,mapping.id,mapping.tenantId,expectedSystemCode,mapping.systemCode,expectedVersion]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }
  async updateVersionedAfterSecretBinding(mapping: ThirdPartyTenantMapping, expectedVersion: number, expectedSystemCode: string): Promise<void> {
    if (mapping.version !== expectedVersion || mapping.state !== 'ACTIVE') throw new TenantError('VERSION_CONFLICT');
    const result = await this.query(`UPDATE foundation.third_party_tenant_mapping SET system_name=$1,parameter_name=$2,external_tenant_id=$3,external_tenant_code=$4,external_tenant_name=$5,description=$6,system_code=$7
      WHERE id=$8 AND tenant_id=$9 AND system_code=$10 AND state='ACTIVE' AND version=$11`, [mapping.systemName ?? null,mapping.parameterName ?? null,
      mapping.externalTenantId ?? null,mapping.externalTenantCode ?? null,mapping.externalTenantName ?? null,mapping.description ?? null,mapping.systemCode,
      mapping.id,mapping.tenantId,expectedSystemCode,expectedVersion]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }
  async disableVersioned(tenantId: string, systemCode: string, expectedVersion: number): Promise<ThirdPartyTenantMapping> {
    const result = await this.query<MappingRow>(`UPDATE foundation.third_party_tenant_mapping SET state='INACTIVE',version=version+1
      WHERE tenant_id=$1 AND system_code=$2 AND state='ACTIVE' AND version=$3 RETURNING ${columns}`, [tenantId,systemCode,expectedVersion]);
    if (result.rowCount !== 1 || !result.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return mapMapping(result.rows[0]);
  }
}

function values(mapping: ThirdPartyTenantMapping): unknown[] {
  return [mapping.id,mapping.tenantId,mapping.systemCode,mapping.systemName ?? null,mapping.parameterName ?? null,mapping.externalTenantId ?? null,
    mapping.externalTenantCode ?? null,mapping.externalTenantName ?? null,mapping.state,mapping.version,mapping.description ?? null];
}
function mapMapping(row: MappingRow): ThirdPartyTenantMapping {
  const base = { id: row.id, tenantId: row.tenant_id, systemCode: row.system_code,
    ...(row.system_name !== null ? { systemName: row.system_name } : {}),
    ...(row.parameter_name !== null ? { parameterName: row.parameter_name } : {}),
    ...(row.external_tenant_code !== null ? { externalTenantCode: row.external_tenant_code } : {}),
    ...(row.external_tenant_name !== null ? { externalTenantName: row.external_tenant_name } : {}),
    ...(row.description !== null ? { description: row.description } : {}), secretConfigured:row.secret_configured,
    version: row.version };
  if (row.state === 'ACTIVE') {
    if (typeof row.external_tenant_id !== 'string' || !row.external_tenant_id.trim() || row.external_tenant_id.trim() !== row.external_tenant_id) {
      throw new TenantError('INVALID_TREE');
    }
    return { ...base, externalTenantId: row.external_tenant_id, state: 'ACTIVE' };
  }
  return { ...base, ...(row.external_tenant_id !== null ? { externalTenantId: row.external_tenant_id } : {}), state: 'INACTIVE' };
}
