import { TenantError, type TenantMoveImpactData, type TenantMoveImpactRepository } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';

const MAX_IMPACT_CANDIDATES = 50_000;

/** Reads only effective-source metadata needed for a tenant move impact; config values are never selected. */
export class PgTenantMoveImpactRepository implements TenantMoveImpactRepository {
  constructor(private readonly query: TransactionQuery) {}

  async load(input: { readonly sourceId: string; readonly targetParentId: string; readonly movedTenantIds: readonly string[] }): Promise<TenantMoveImpactData> {
    if (!input || !Array.isArray(input.movedTenantIds) || input.movedTenantIds.length < 1 || input.movedTenantIds.length > 10_000) {
      throw new TenantError('INVALID_INPUT');
    }
    const moved = [...new Set(input.movedTenantIds)];
    if (moved.length !== input.movedTenantIds.length || !moved.includes(input.sourceId)) throw new TenantError('INVALID_TREE');

    const [oldChain, newChain, internal] = await Promise.all([
      this.query<{ ancestor_id: string; depth: number }>('SELECT ancestor_id,depth FROM foundation.tenant_closure WHERE descendant_id=$1 ORDER BY depth,ancestor_id', [input.sourceId]),
      this.query<{ ancestor_id: string; depth: number }>('SELECT ancestor_id,depth FROM foundation.tenant_closure WHERE descendant_id=$1 ORDER BY depth,ancestor_id', [input.targetParentId]),
      this.query<{ ancestor_id: string; descendant_id: string; depth: number }>(`SELECT ancestor_id,descendant_id,depth FROM foundation.tenant_closure
        WHERE ancestor_id=ANY($1::text[]) AND descendant_id=ANY($1::text[]) ORDER BY descendant_id,depth,ancestor_id`, [moved]),
    ]);
    const movedSet = new Set(moved);
    const oldExternalAncestors = oldChain.rows.map(row => row.ancestor_id).filter(id => !movedSet.has(id) && id !== input.sourceId);
    const newExternalAncestors = newChain.rows.map(row => row.ancestor_id).filter(id => !movedSet.has(id));
    if (oldExternalAncestors[0] !== oldChain.rows.find(row => row.depth === 1)?.ancestor_id ||
        newExternalAncestors[0] !== input.targetParentId) throw new TenantError('INVALID_TREE');
    const scopes = [...new Set([...moved, ...oldExternalAncestors, ...newExternalAncestors])];

    const configRows = await this.query<{ tenant_id: string | null; id: string; namespace: string; config_key: string; version: number; secret_configured: boolean }>(`SELECT s.tenant_id,n.id,n.namespace,n.config_key,n.version,n.secret_configured
      FROM foundation.config_node n JOIN foundation.config_scope s ON s.id=n.scope_id
      WHERE ((s.scope_type='PLATFORM' AND s.tenant_id IS NULL) OR (s.scope_type='TENANT' AND s.tenant_id=ANY($1::text[])))
        AND n.node_type='VALUE' AND n.state='ACTIVE'
      ORDER BY s.tenant_id NULLS FIRST,n.namespace COLLATE "C",n.config_key COLLATE "C",n.id LIMIT $2`,
      [scopes, MAX_IMPACT_CANDIDATES + 1]);
    if (configRows.rows.length > MAX_IMPACT_CANDIDATES) throw new TenantError('MOVE_LIMIT_EXCEEDED');
    const adminRows = await this.query<{ id: string; subject_id: string; scope_tenant_id: string; actions: string[]; version: number }>(`SELECT id,subject_id,scope_tenant_id,actions,version
      FROM foundation.administrator WHERE scope_type='SUBTREE' AND state='ACTIVE' AND scope_tenant_id=ANY($1::text[])
      ORDER BY id LIMIT $2`, [[...new Set([...oldExternalAncestors, ...newExternalAncestors])], MAX_IMPACT_CANDIDATES + 1]);
    if (adminRows.rows.length > MAX_IMPACT_CANDIDATES) throw new TenantError('MOVE_LIMIT_EXCEEDED');

    return {
      internalAncestors: internal.rows.map(row => ({ tenantId: row.descendant_id, ancestorTenantId: row.ancestor_id, depth: row.depth })),
      oldExternalAncestors,
      newExternalAncestors,
      configCandidates: configRows.rows.map(row => ({ tenantId: row.tenant_id, nodeId: row.id, namespace: row.namespace,
        key: row.config_key, version: row.version, secretConfigured: row.secret_configured })),
      administrators: adminRows.rows.map(row => ({ grantId: row.id, subjectId: row.subject_id,
        scopeTenantId: row.scope_tenant_id, actions: row.actions, version: row.version })),
    };
  }
}
