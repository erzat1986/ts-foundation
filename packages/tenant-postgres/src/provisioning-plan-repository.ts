import { TenantError } from '@ts-foundation/tenant-core';
import type { ProvisioningPlan, ProvisioningPlanRepository } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';

export class PgProvisioningPlanRepository implements ProvisioningPlanRepository {
  constructor(private readonly query: TransactionQuery) {}

  async lockTenant(tenantId: string): Promise<void> {
    const result = await this.query('SELECT id FROM foundation.tenant WHERE id=$1 FOR UPDATE', [tenantId]);
    if (result.rowCount !== 1) throw new TenantError('NOT_FOUND');
  }

  async getProvisioningState(tenantId: string): Promise<ProvisioningPlanRepositoryState | null> {
    const result = await this.query<{ provisioning_state: ProvisioningPlanRepositoryState }>(
      'SELECT provisioning_state FROM foundation.tenant WHERE id=$1', [tenantId]);
    return result.rows[0]?.provisioning_state ?? null;
  }

  async getCurrent(tenantId: string): Promise<ProvisioningPlan | null> {
    const result = await this.query<PlanRow>(
      `SELECT p.tenant_id,p.version,p.target_kind,p.provider_id,p.target_ref,p.migration_policy_id,p.routes,p.created_at
       FROM foundation.provisioning_plan_current c
       JOIN foundation.provisioning_plan p ON p.tenant_id=c.tenant_id AND p.version=c.version
       WHERE c.tenant_id=$1`, [tenantId]);
    const row = result.rows[0];
    if (!row) return null;
    if (!Array.isArray(row.routes)) throw new TenantError('INVALID_INPUT');
    const version = Number(row.version);
    const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
    if (!Number.isSafeInteger(version) || version < 1 || !Number.isFinite(createdAt.getTime())) {
      throw new TenantError('INVALID_INPUT');
    }
    return Object.freeze({ tenantId: row.tenant_id, version, targetKind: row.target_kind,
      providerId: row.provider_id, targetRef: row.target_ref, migrationPolicyId: row.migration_policy_id,
      routes: Object.freeze(row.routes.map(route => Object.freeze(route))),
      createdAt: createdAt.toISOString() });
  }

  async putVersioned(plan: ProvisioningPlan, expectedVersion: number | null, audit: { readonly actorId: string; readonly requestId: string }): Promise<void> {
    const currentVersion = expectedVersion ?? 0;
    if (!Number.isSafeInteger(currentVersion) || currentVersion < 0 || !Number.isSafeInteger(plan.version)
      || plan.version !== currentVersion + 1) throw new TenantError('VERSION_CONFLICT');
    await this.query(`INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)`,
    [plan.tenantId,plan.version,plan.targetKind,plan.providerId,plan.targetRef,plan.migrationPolicyId,JSON.stringify(plan.routes),audit.actorId,audit.requestId,plan.createdAt]);
    if (expectedVersion === null) {
      await this.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,$2)', [plan.tenantId,plan.version]);
      return;
    }
    const changed = await this.query('UPDATE foundation.provisioning_plan_current SET version=$1 WHERE tenant_id=$2 AND version=$3',
      [plan.version,plan.tenantId,expectedVersion]);
    if (changed.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }

  async assertNoActiveWorkflow(tenantId: string): Promise<void> {
    const result = await this.query('SELECT 1 FROM foundation.workflow WHERE tenant_id=$1 AND state IN (\'PENDING\',\'RUNNING\') LIMIT 1', [tenantId]);
    if (result.rowCount) throw new TenantError('CONFLICT');
  }

  async assertNoUnknownExternalResource(tenantId: string): Promise<void> {
    const result = await this.query("SELECT 1 FROM foundation.provisioning_resource WHERE tenant_id=$1 AND status IN ('UNKNOWN','CREATE_UNKNOWN') LIMIT 1", [tenantId]);
    if (result.rowCount) throw new TenantError('CONFLICT');
  }
}

type ProvisioningPlanRepositoryState = 'PENDING' | 'PROVISIONING' | 'READY' | 'FAILED';
interface PlanRow {
  readonly tenant_id: string;
  readonly version: number | string;
  readonly target_kind: ProvisioningPlan['targetKind'];
  readonly provider_id: string;
  readonly target_ref: string;
  readonly migration_policy_id: string;
  readonly routes: ProvisioningPlan['routes'];
  readonly created_at: Date | string;
}
