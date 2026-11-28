import type { TenantContext } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import type { createE2EApplication } from './application.js';
import type { TenantE2EFixtures } from './manifest.js';

export async function assertTenantE2EFixturePreconditions(input: {
  readonly pool: Pool;
  readonly fixtures: TenantE2EFixtures;
  readonly tenantIds: readonly string[];
  readonly subjectId: string;
  readonly moveSourceId: string;
  readonly moveTargetId: string;
  readonly moveAdminScopeId: string;
  readonly actor: TenantContext;
  readonly services: ReturnType<typeof createE2EApplication>['services'];
  readonly runId: string;
}): Promise<void> {
  const { pool, fixtures } = input;
  const tenants = await pool.query<{ id: string }>('SELECT id FROM foundation.tenant WHERE id=ANY($1::text[])', [input.tenantIds]);
  if (tenants.rowCount !== input.tenantIds.length) throw new Error('TENANT_E2E_SEED_TENANTS_INCOMPLETE');
  const provisioned = await pool.query<{ count: number }>(`SELECT count(DISTINCT t.id)::int AS count FROM foundation.tenant t
    JOIN foundation.workflow w ON w.tenant_id=t.id AND w.type='PROVISION' AND w.state='COMPLETE'
    JOIN foundation.provisioning_plan_current pc ON pc.tenant_id=t.id AND pc.version=w.plan_version
    JOIN foundation.provisioning_resource r ON r.workflow_id=w.id AND r.plan_version=w.plan_version
      AND r.step='VERIFY' AND r.status='VERIFIED' AND r.outcome='CONFIRMED'
    WHERE t.id=ANY($1::text[]) AND t.provisioning_state='READY'`, [input.tenantIds]);
  if (provisioned.rows[0]?.count !== input.tenantIds.length) throw new Error('TENANT_E2E_SEED_PROVISIONING_HISTORY_INCOMPLETE');
  const moveGrant = await pool.query(`SELECT 1 FROM foundation.administrator WHERE subject_id=$1 AND scope_type='SUBTREE' AND scope_tenant_id=$2 AND state='ACTIVE'`, [input.subjectId, input.moveAdminScopeId]);
  if (moveGrant.rowCount !== 1) throw new Error('TENANT_E2E_SEED_MOVE_ADMIN_IMPACT_MISSING');
  const moveConfig = await pool.query(`SELECT 1 FROM foundation.config_node WHERE namespace=$1 AND config_key=$2 AND state='ACTIVE'`, [fixtures.CONFIG_NAMESPACE, `${fixtures.CONFIG_KEY}-move`]);
  if (moveConfig.rowCount !== 2) throw new Error('TENANT_E2E_SEED_MOVE_CONFIG_IMPACT_MISSING');
  const failedJob = await pool.query(`SELECT 1 FROM foundation.workflow WHERE id=$1 AND type='TENANT_PURGE' AND state='FAILED' AND step='DATA_CLEANUP'`, [fixtures.FAILED_JOB_ID]);
  if (failedJob.rowCount !== 1) throw new Error('TENANT_E2E_SEED_FAILED_JOB_MISSING');
  const archived = await pool.query(`SELECT 1 FROM foundation.tenant WHERE id=$1 AND local_state='ARCHIVED'`, [fixtures.PURGE_TENANT_ID]);
  if (archived.rowCount !== 1) throw new Error('TENANT_E2E_SEED_PURGE_TENANT_NOT_ARCHIVED');
  const publishedRoute = await pool.query(`SELECT 1 FROM foundation.datasource_binding b JOIN foundation.data_route r
    ON r.binding_id=b.id AND r.binding_version=b.version WHERE b.tenant_id=$1 AND b.alias='e2e-default' AND b.state='ACTIVE'`, [fixtures.ROUTE_TENANT_ID]);
  if (publishedRoute.rowCount !== 1) throw new Error('TENANT_E2E_SEED_PUBLISHED_ROUTE_MISSING');
  const preview = await input.services.moves.preview(input.actor, input.moveSourceId, input.moveTargetId,
    `e2e-preview-${input.runId}`, `e2e-preview-request-${input.runId}`);
  if (preview.configurationChanges.length === 0) throw new Error('TENANT_E2E_SEED_MOVE_CONFIG_IMPACT_EMPTY');
  if (preview.administratorChanges.length === 0) throw new Error('TENANT_E2E_SEED_MOVE_ADMIN_IMPACT_EMPTY');
}
