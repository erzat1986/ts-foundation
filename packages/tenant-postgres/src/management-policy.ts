import type { TransactionQuery } from './tenant-repository.js';
import type { Pool } from 'pg';
import type { ManagementPolicy, TenantContext, IdentityRevalidator } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import { requireIdentity } from './identity-check.js';
export class PgManagementPolicy implements ManagementPolicy {
  private readonly query: TransactionQuery;
  constructor(source: Pool | TransactionQuery, private readonly identityRevalidator?: IdentityRevalidator) {
    this.query = typeof source === 'function' ? source : (sql, values) => source.query(sql, values);
  }
  private async verify(actor: TenantContext): Promise<void> {
    if (this.identityRevalidator) await this.identityRevalidator(actor);
    // 无论宿主回调是否成功，都在当前控制面事务内重读并锁住会话与主体；
    // 让本地禁用/撤销不能插入授权检查与后续受保护写入之间。
    await requireIdentity(this.query, actor);
  }
  async checkPlatform(actor: TenantContext, action: string): Promise<void> {
    await this.verify(actor);
    const result = await this.query("SELECT 1 FROM foundation.administrator WHERE subject_id=$1 AND state='ACTIVE' AND scope_type='PLATFORM' AND (actions @> ARRAY[$2]::text[] OR actions @> ARRAY['*']::text[]) LIMIT 1 FOR SHARE", [actor.subjectId,action]);
    if (result.rowCount !== 1) throw new TenantError('FORBIDDEN');
  }
  async checkManagement(actor: TenantContext, target: string, action: string): Promise<void> {
    await this.verify(actor);
    const result = await this.query("SELECT 1 FROM foundation.administrator a WHERE a.subject_id=$1 AND a.state='ACTIVE' AND (a.actions @> ARRAY[$3]::text[] OR a.actions @> ARRAY['*']::text[]) AND (a.scope_type='PLATFORM' OR (a.scope_type='SUBTREE' AND EXISTS(SELECT 1 FROM foundation.tenant_closure c WHERE c.ancestor_id=a.scope_tenant_id AND c.descendant_id=$2))) LIMIT 1 FOR SHARE OF a", [actor.subjectId,target,action]);
    if (result.rowCount !== 1) throw new TenantError('FORBIDDEN');
  }
}
