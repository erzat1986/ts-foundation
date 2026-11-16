import type { AccessGrant, BusinessGrantRepository } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';

interface GrantRow {
  id: string; subject_id: string; target_tenant_id: string; resource: string; actions: string[];
  include_descendants: boolean; valid_from: Date | string; expires_at: Date | string;
  state: 'ACTIVE' | 'REVOKED'; version: number;
}
const toGrant = (row: GrantRow): AccessGrant => ({
  id: row.id, subjectId: row.subject_id, targetTenantId: row.target_tenant_id, resource: row.resource,
  actions: row.actions, includeDescendants: row.include_descendants,
  validFrom: new Date(row.valid_from).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
  state: row.state, version: row.version,
});

export class PgBusinessGrantRepository implements BusinessGrantRepository {
  constructor(private readonly query: TransactionQuery) {}

  async getAccessGrant(id: string): Promise<AccessGrant | null> {
    const result = await this.query<GrantRow>('SELECT id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version FROM foundation.access_grant WHERE id=$1', [id]);
    return result.rows[0] ? toGrant(result.rows[0]) : null;
  }

  async insertAccessGrant(grant: AccessGrant, issuerId: string): Promise<void> {
    await this.query('INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [
      grant.id, grant.subjectId, grant.targetTenantId, grant.resource, grant.actions, grant.includeDescendants,
      grant.validFrom, grant.expiresAt, grant.state, grant.version, issuerId,
    ]);
  }

  async revokeAccessGrant(id: string, expectedVersion: number): Promise<AccessGrant> {
    const current = await this.getAccessGrant(id);
    if (!current) throw new TenantError('NOT_FOUND');
    if (current.state !== 'ACTIVE' || current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
    const result = await this.query<GrantRow>("UPDATE foundation.access_grant SET state='REVOKED',version=version+1 WHERE id=$1 AND state='ACTIVE' AND version=$2 RETURNING id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version", [id, expectedVersion]);
    if (!result.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return toGrant(result.rows[0]);
  }
}
