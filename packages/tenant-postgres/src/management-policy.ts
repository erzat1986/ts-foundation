import type { Pool } from 'pg';
import type { ManagementPolicy, TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import { requireIdentity } from './identity-check.js';
export class PgManagementPolicy implements ManagementPolicy {
  constructor(private readonly pool: Pool) {}
  async checkPlatform(actor: TenantContext, action: string): Promise<void> {
    await requireIdentity((sql,values) => this.pool.query(sql,values), actor);
    const result = await this.pool.query("SELECT 1 FROM foundation.administrator WHERE subject_id=$1 AND state='ACTIVE' AND scope_type='PLATFORM' AND (actions @> ARRAY[$2]::text[] OR actions @> ARRAY['*']::text[]) LIMIT 1", [actor.subjectId,action]);
    if (result.rowCount !== 1) throw new TenantError('FORBIDDEN');
  }
  async checkManagement(actor: TenantContext, target: string, action: string): Promise<void> {
    await requireIdentity((sql,values) => this.pool.query(sql,values), actor);
    const result = await this.pool.query("SELECT 1 FROM foundation.administrator a WHERE a.subject_id=$1 AND a.state='ACTIVE' AND (a.actions @> ARRAY[$3]::text[] OR a.actions @> ARRAY['*']::text[]) AND (a.scope_type='PLATFORM' OR (a.scope_type='SUBTREE' AND EXISTS(SELECT 1 FROM foundation.tenant_closure c WHERE c.ancestor_id=a.scope_tenant_id AND c.descendant_id=$2))) LIMIT 1", [actor.subjectId,target,action]);
    if (result.rowCount !== 1) throw new TenantError('FORBIDDEN');
  }
}
