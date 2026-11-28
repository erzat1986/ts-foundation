import type { BusinessScope, TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import { requireIdentity } from './identity-check.js';
import type { TransactionQuery } from './tenant-repository.js';

export interface BusinessPermitSnapshot {
  readonly ancestorIds: readonly string[];
  readonly grantIds: readonly string[];
  readonly treeVersion: number;
  readonly routeVersion: null;
}

// 只能在 PgSecurityBarrier 持共享许可且事务登记点内调用；屏障会先过滤待撤销grant。
export async function authorizeBusinessPermit(
  query: TransactionQuery,
  actor: TenantContext,
  scope: BusinessScope,
  blockedGrantIds: readonly string[],
  now: number,
): Promise<BusinessPermitSnapshot> {
  assertTrustedContext(actor);
  if (!scope.targetTenantId || !scope.resource || scope.resource === '*' || !scope.action || scope.action === '*' || !Number.isFinite(now)) {
    throw new TenantError('INVALID_INPUT');
  }

  await requireIdentity(query, actor);
  const lineage = await query<{ id: string; local_state: string; provisioning_state: string }>(
    `SELECT t.id,t.local_state,t.provisioning_state
       FROM foundation.tenant_closure c
       JOIN foundation.tenant t ON t.id=c.ancestor_id
      WHERE c.descendant_id=$1
      ORDER BY c.depth ASC
      FOR SHARE OF t`,
    [scope.targetTenantId],
  );
  if (!lineage.rows.some(row => row.id === scope.targetTenantId)) throw new TenantError('NOT_FOUND');
  if (lineage.rows.length > 64 || lineage.rows.some(row => row.local_state !== 'ACTIVE' || row.provisioning_state !== 'READY')) {
    throw new TenantError('FORBIDDEN');
  }
  const membership = await query(
    "SELECT 1 FROM foundation.membership WHERE tenant_id=$1 AND subject_id=$2 AND state='ACTIVE'",
    [scope.targetTenantId, actor.subjectId],
  );
  if (membership.rowCount !== 1) throw new TenantError('FORBIDDEN');
  const ancestorIds = lineage.rows.map(row => row.id);
  const grants = await query<{ id: string }>(
    `SELECT g.id
       FROM foundation.access_grant g
      WHERE g.subject_id=$1 AND g.state='ACTIVE'
        AND g.resource=$2 AND $3=ANY(g.actions)
        AND g.valid_from<=to_timestamp($4::double precision/1000)
        AND g.expires_at>to_timestamp($4::double precision/1000)
        AND g.id<>ALL($5::text[])
        AND (g.target_tenant_id=$6 OR (g.include_descendants AND g.target_tenant_id=ANY($7::text[])))
      ORDER BY g.id`,
    [actor.subjectId, scope.resource, scope.action, now, [...blockedGrantIds], scope.targetTenantId, ancestorIds],
  );
  if (grants.rowCount === 0) throw new TenantError('FORBIDDEN');
  const tree = await query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton');
  if (!tree.rows[0]) throw new TenantError('INVALID_TREE');
  return {
    ancestorIds,
    grantIds: grants.rows.map(row => row.id),
    treeVersion: tree.rows[0].version,
    routeVersion: null,
  };
}
