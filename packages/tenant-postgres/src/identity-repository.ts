import { TREE_LOCK } from './tree-lock.js';
import type { AdministratorGrant, IdentityManagementRepository, Membership, VerifiedIdentity, IdentityRevalidator } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';
import { requireIdentity } from './identity-check.js';
interface AdminRow { id: string; subject_id: string; scope_type: 'PLATFORM' | 'SUBTREE'; scope_tenant_id: string | null; actions: string[]; is_owner: boolean; state: 'ACTIVE' | 'REVOKED'; version: number; }
const toGrant = (row: AdminRow): AdministratorGrant => ({ id: row.id, subjectId: row.subject_id, scope: row.scope_type === 'PLATFORM' ? { type: 'PLATFORM' } : { type: 'SUBTREE', tenantId: row.scope_tenant_id! }, actions: row.actions, isOwner: row.is_owner, state: row.state, version: row.version });
export class PgIdentityRepository implements IdentityManagementRepository {
  constructor(private readonly query: TransactionQuery, private readonly revalidate?: IdentityRevalidator) {}
  async verifyIdentity(identity: VerifiedIdentity): Promise<void> { if (this.revalidate) await this.revalidate(identity); else await requireIdentity(this.query,identity); }
  async getEnabledSubjectVersion(subjectId: string): Promise<number> {
    const result = await this.query<{ session_version: number }>('SELECT session_version FROM foundation.identity_subject WHERE id=$1 AND enabled', [subjectId]);
    if (!result.rows[0]) throw new TenantError('NOT_FOUND');
    return result.rows[0].session_version;
  }
  async assertCanDisableSubject(subjectId: string): Promise<void> {
    const own = await this.query("SELECT 1 FROM foundation.administrator WHERE subject_id=$1 AND is_owner AND state='ACTIVE' LIMIT 1", [subjectId]);
    if (!own.rowCount) return;
    const others = await this.query("SELECT 1 FROM foundation.administrator a JOIN foundation.identity_subject i ON i.id=a.subject_id WHERE a.subject_id<>$1 AND a.is_owner AND a.state='ACTIVE' AND i.enabled AND NOT EXISTS (SELECT 1 FROM foundation.security_intent si WHERE si.kind='SUBJECT' AND si.target_id=a.subject_id AND si.state NOT IN ('COMPLETE','CANCELLED')) LIMIT 1", [subjectId]);
    if (!others.rowCount) throw new TenantError('LAST_PLATFORM_OWNER');
  }
  async disableSubject(subjectId: string, expectedVersion: number): Promise<number> {
    await this.query('SELECT pg_advisory_xact_lock($1,$2)', [...TREE_LOCK]);
    await this.assertCanDisableSubject(subjectId);
    const updated = await this.query<{ session_version: number }>('UPDATE foundation.identity_subject SET enabled=false,session_version=session_version+1 WHERE id=$1 AND enabled AND session_version=$2 RETURNING session_version', [subjectId,expectedVersion]);
    if (!updated.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return updated.rows[0].session_version;
  }
  async getOwnedSessionVersion(subjectId: string, sessionRef: string): Promise<number> {
    const result = await this.query<{ session_version: number }>('SELECT s.session_version FROM foundation.identity_session s WHERE s.id::text=$1 AND s.subject_id=$2', [sessionRef,subjectId]);
    if (!result.rows[0]) throw new TenantError('NOT_FOUND');
    return result.rows[0].session_version;
  }
  async revokeSession(subjectId: string, sessionRef: string, expectedVersion: number): Promise<number> {
    const result = await this.query<{ session_version: number }>('DELETE FROM foundation.identity_session WHERE id::text=$1 AND subject_id=$2 AND session_version=$3 RETURNING session_version', [sessionRef,subjectId,expectedVersion]);
    if (!result.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return result.rows[0].session_version;
  }
  async claimBootstrap(subjectId: string): Promise<void> {
    const result = await this.query('INSERT INTO foundation.bootstrap(singleton,subject_id) VALUES(true,$1) ON CONFLICT DO NOTHING RETURNING singleton', [subjectId]);
    if (result.rowCount !== 1) throw new TenantError('ALREADY_INITIALIZED');
  }
  async addMember(tenantId: string, subjectId: string): Promise<Membership> {
    const result = await this.query<Membership>(`INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1) ON CONFLICT(tenant_id,subject_id) DO UPDATE SET state='ACTIVE',version=foundation.membership.version+1 RETURNING tenant_id AS "tenantId",subject_id AS "subjectId",state,version`, [tenantId,subjectId]);
    return result.rows[0]!;
  }
  async getMembership(tenantId: string, subjectId: string): Promise<Membership | null> {
    const result = await this.query<Membership>(`SELECT tenant_id AS "tenantId",subject_id AS "subjectId",state,version
      FROM foundation.membership WHERE tenant_id=$1 AND subject_id=$2`,[tenantId,subjectId]);
    return result.rows[0] ?? null;
  }
  async assertMembershipNotPending(tenantId: string, subjectId: string): Promise<void> {
    const result = await this.query('SELECT 1 FROM foundation.security_intent WHERE kind=\'MEMBERSHIP\' AND target_id=$1 AND subject_id=$2 AND state NOT IN (\'COMPLETE\',\'CANCELLED\') LIMIT 1', [tenantId,subjectId]);
    if (result.rowCount) throw new TenantError('SECURITY_PENDING');
  }
  async removeMember(tenantId: string, subjectId: string, expectedVersion: number): Promise<Membership> {
    const result = await this.query<Membership>(`UPDATE foundation.membership SET state='REVOKED',version=version+1 WHERE tenant_id=$1 AND subject_id=$2 AND state='ACTIVE' AND version=$3 RETURNING tenant_id AS "tenantId",subject_id AS "subjectId",state,version`, [tenantId,subjectId,expectedVersion]);
    if (!result.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return result.rows[0];
  }
  async patchMember(tenantId: string, sourceSubjectId: string, expectedVersion: number, destinationSubjectId: string,
    destinationExpectedVersion: number, state: Membership['state']): Promise<Membership> {
    if (sourceSubjectId === destinationSubjectId) {
      const updated = await this.query<Membership>(`UPDATE foundation.membership SET state=$4,version=version+1
        WHERE tenant_id=$1 AND subject_id=$2 AND version=$3 RETURNING tenant_id AS "tenantId",subject_id AS "subjectId",state,version`,
      [tenantId,sourceSubjectId,expectedVersion,state]);
      if (!updated.rows[0]) throw new TenantError('VERSION_CONFLICT');
      return updated.rows[0];
    }
    const revoked = await this.query(`UPDATE foundation.membership SET state='REVOKED',version=version+1
      WHERE tenant_id=$1 AND subject_id=$2 AND version=$3 RETURNING subject_id`,[tenantId,sourceSubjectId,expectedVersion]);
    if (!revoked.rows[0]) throw new TenantError('VERSION_CONFLICT');
    if (destinationExpectedVersion === 0) {
      const inserted = await this.query<Membership>(`INSERT INTO foundation.membership(tenant_id,subject_id,state,version)
        VALUES($1,$2,$3,1) RETURNING tenant_id AS "tenantId",subject_id AS "subjectId",state,version`,[tenantId,destinationSubjectId,state]);
      return inserted.rows[0]!;
    }
    const updated = await this.query<Membership>(`UPDATE foundation.membership SET state=$4,version=version+1
      WHERE tenant_id=$1 AND subject_id=$2 AND state='REVOKED' AND version=$3
      RETURNING tenant_id AS "tenantId",subject_id AS "subjectId",state,version`,[tenantId,destinationSubjectId,destinationExpectedVersion,state]);
    if (!updated.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return updated.rows[0];
  }
  async listMemberships(subjectId: string): Promise<readonly Membership[]> {
    return (await this.query<Membership>(`SELECT tenant_id AS "tenantId",subject_id AS "subjectId",state,version FROM foundation.membership WHERE subject_id=$1 AND state='ACTIVE' ORDER BY tenant_id`, [subjectId])).rows;
  }
  async listByTenantPage(tenantId: string, limit: number, afterSubjectId?: string): Promise<readonly Membership[]> {
    const result = afterSubjectId === undefined
      ? await this.query<Membership>(`SELECT tenant_id AS "tenantId",subject_id AS "subjectId",state,version FROM foundation.membership WHERE tenant_id=$1 ORDER BY subject_id LIMIT $2`, [tenantId, limit])
      : await this.query<Membership>(`SELECT tenant_id AS "tenantId",subject_id AS "subjectId",state,version FROM foundation.membership WHERE tenant_id=$1 AND subject_id>$2 ORDER BY subject_id LIMIT $3`, [tenantId, afterSubjectId, limit]);
    return result.rows;
  }
  async grantAdministrator(grant: AdministratorGrant): Promise<void> {
    await this.query('INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [grant.id,grant.subjectId,grant.scope.type,grant.scope.type === 'SUBTREE' ? grant.scope.tenantId : null,grant.actions,grant.isOwner,grant.state,grant.version]);
  }
  async getAdministrator(id: string): Promise<AdministratorGrant | null> {
    const result = await this.query<AdminRow>('SELECT * FROM foundation.administrator WHERE id=$1', [id]);
    return result.rows[0] ? toGrant(result.rows[0]) : null;
  }
  async listAdministratorsByTenantPage(tenantId: string, limit: number, afterId?: string): Promise<readonly AdministratorGrant[]> {
    const result = afterId === undefined
      ? await this.query<AdminRow>(`SELECT * FROM foundation.administrator WHERE scope_type='SUBTREE' AND scope_tenant_id=$1 ORDER BY id LIMIT $2`, [tenantId, limit])
      : await this.query<AdminRow>(`SELECT * FROM foundation.administrator WHERE scope_type='SUBTREE' AND scope_tenant_id=$1 AND id>$2 ORDER BY id LIMIT $3`, [tenantId, afterId, limit]);
    return result.rows.map(toGrant);
  }
  async updateAdministrator(id: string, tenantId: string, expectedVersion: number,
    change: { readonly subjectId?: string; readonly actions?: readonly string[] }): Promise<AdministratorGrant> {
    const current = await this.getAdministrator(id);
    if (!current || current.scope.type !== 'SUBTREE' || current.scope.tenantId !== tenantId || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
    if (current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
    const updated = await this.query<AdminRow>(`UPDATE foundation.administrator SET subject_id=$2,actions=$3,version=version+1
      WHERE id=$1 AND scope_type='SUBTREE' AND scope_tenant_id=$4 AND state='ACTIVE' AND version=$5 RETURNING *`,
    [id,change.subjectId ?? current.subjectId,change.actions ?? current.actions,tenantId,expectedVersion]);
    if (!updated.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return toGrant(updated.rows[0]);
  }
  async revokeAdministrator(id: string, expectedVersion: number): Promise<AdministratorGrant> {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new TenantError('INVALID_INPUT');
    await this.query('SELECT pg_advisory_xact_lock($1,$2)', [...TREE_LOCK]);
    const grant = await this.getAdministrator(id);
    if (!grant || grant.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
    if (grant.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
    if (grant.isOwner) {
      const count = await this.query<{ n: number }>("SELECT count(*)::int AS n FROM foundation.administrator a JOIN foundation.identity_subject i ON i.id=a.subject_id WHERE a.is_owner AND a.state='ACTIVE' AND i.enabled AND a.id<>$1", [id]);
      if (count.rows[0]!.n < 1) throw new TenantError('LAST_PLATFORM_OWNER');
    }
    const updated = await this.query<AdminRow>("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE id=$1 AND state='ACTIVE' AND version=$2 RETURNING *", [id,grant.version]);
    if (!updated.rows[0]) throw new TenantError('VERSION_CONFLICT');
    return toGrant(updated.rows[0]);
  }
}
