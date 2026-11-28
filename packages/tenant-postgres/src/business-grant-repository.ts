import type { AccessGrant, BusinessGrantRepository } from '@ts-foundation/tenant-core';
import { MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES, TenantError } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';
import { TREE_LOCK } from './tree-lock.js';

interface GrantRow {
  id: string; subject_id: string; target_tenant_id: string; resource: string; actions: string[];
  include_descendants: boolean; valid_from: Date | string; expires_at: Date | string;
  state: 'ACTIVE' | 'REVOKED'; version: number;
}
const toGrant = (row: GrantRow): AccessGrant => {
  const validFrom = toTimestamp(row.valid_from);
  const expiresAt = toTimestamp(row.expires_at);
  if (!isIdentifier(row.id) || !isIdentifier(row.subject_id) || !isIdentifier(row.target_tenant_id)
    || !isIdentifier(row.resource) || !Array.isArray(row.actions) || row.actions.length === 0
    || row.actions.some(action => !isIdentifier(action)) || typeof row.include_descendants !== 'boolean'
    || row.state !== 'ACTIVE' && row.state !== 'REVOKED'
    || !Number.isSafeInteger(row.version) || row.version < 1 || !validFrom || !expiresAt || expiresAt <= validFrom) {
    throw new TenantError('INVALID_TREE');
  }
  return { id: row.id, subjectId: row.subject_id, targetTenantId: row.target_tenant_id, resource: row.resource,
    actions: [...row.actions], includeDescendants: row.include_descendants, validFrom, expiresAt,
    state: row.state, version: row.version };
};

function toTimestamp(value: Date | string): string | null {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}

export class PgBusinessGrantRepository implements BusinessGrantRepository {
  constructor(private readonly query: TransactionQuery) {}

  private async lockTenantTree(): Promise<void> {
    // Grant集合影响租户迁移授权快照，所有grant写入共用树锁以避免迁移与发行/撤销竞态。
    await this.query('SELECT pg_advisory_xact_lock($1,$2)', [...TREE_LOCK]);
  }

  async listActiveDescendantGrants(targetTenantIds: readonly string[], evaluatedAt: string): Promise<readonly AccessGrant[]> {
    if (new Set(targetTenantIds).size !== targetTenantIds.length || targetTenantIds.some(id => typeof id !== 'string' || !id || id.trim() !== id)) throw new TenantError('INVALID_INPUT');
    if (!Number.isFinite(Date.parse(evaluatedAt))) throw new TenantError('INVALID_INPUT');
    if (targetTenantIds.length === 0) return [];
    const result = await this.query<GrantRow>("SELECT id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version FROM foundation.access_grant WHERE state='ACTIVE' AND include_descendants AND valid_from<=$2 AND expires_at>$2 AND target_tenant_id=ANY($1::text[]) ORDER BY id LIMIT $3", [targetTenantIds,evaluatedAt,MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES + 1]);
    if (result.rows.length > MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES) throw new TenantError('MOVE_LIMIT_EXCEEDED');
    return result.rows.map(toGrant);
  }

  async getAccessGrant(id: string): Promise<AccessGrant | null> {
    const result = await this.query<GrantRow>('SELECT id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version FROM foundation.access_grant WHERE id=$1', [id]);
    return result.rows[0] ? toGrant(result.rows[0]) : null;
  }

  async listByTenantPage(tenantId: string, limit: number, afterGrantId?: string): Promise<readonly AccessGrant[]> {
    const result = afterGrantId === undefined
      ? await this.query<GrantRow>(`SELECT id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version FROM foundation.access_grant WHERE target_tenant_id=$1 ORDER BY id LIMIT $2`, [tenantId, limit])
      : await this.query<GrantRow>(`SELECT id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version FROM foundation.access_grant WHERE target_tenant_id=$1 AND id>$2 ORDER BY id LIMIT $3`, [tenantId, afterGrantId, limit]);
    return result.rows.map(toGrant);
  }

  async insertAccessGrant(grant: AccessGrant, issuerId: string): Promise<void> {
    await this.lockTenantTree();
    await this.query('INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [
      grant.id, grant.subjectId, grant.targetTenantId, grant.resource, grant.actions, grant.includeDescendants,
      grant.validFrom, grant.expiresAt, grant.state, grant.version, issuerId,
    ]);
  }

  async revokeAccessGrant(id: string, expectedVersion: number): Promise<AccessGrant> {
    await this.lockTenantTree();
    const current = await this.getAccessGrant(id);
    if (!current) throw new TenantError('NOT_FOUND');
    if (current.state !== 'ACTIVE' || current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
    const result = await this.query<GrantRow>("UPDATE foundation.access_grant SET state='REVOKED',version=version+1 WHERE id=$1 AND state='ACTIVE' AND version=$2 RETURNING id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version", [id, expectedVersion]);
    if (!result.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return toGrant(result.rows[0]);
  }

  async updateAccessGrant(grant: AccessGrant, expectedVersion: number): Promise<AccessGrant> {
    await this.lockTenantTree();
    const result = await this.query<GrantRow>(`UPDATE foundation.access_grant
      SET subject_id=$2,target_tenant_id=$3,resource=$4,actions=$5,include_descendants=$6,expires_at=$7,version=version+1
      WHERE id=$1 AND state='ACTIVE' AND version=$8
      RETURNING id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version`, [
      grant.id,grant.subjectId,grant.targetTenantId,grant.resource,grant.actions,grant.includeDescendants,grant.expiresAt,expectedVersion,
    ]);
    if (!result.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return toGrant(result.rows[0]);
  }
}
