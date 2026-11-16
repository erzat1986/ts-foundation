import type { BusinessScope, TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import type { EffectLease } from './security-barrier.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { authorizeBusinessPermit } from './business-authorization.js';

export interface AuthorizedOperationContext {
  readonly effectId: string;
  readonly signal: AbortSignal;
}

export class PgBusinessPermitService {
  private readonly barrier: PgSecurityBarrier;

  constructor(pool: Pool, options: { lockTimeoutMs?: number } = {}) {
    this.barrier = new PgSecurityBarrier(pool, options);
  }

  /**
   * 在当前身份、成员、租户祖先和业务grant通过重验后执行数据库读写。
   * operation只有在其本地业务事务已确定提交/完成后才能resolve；抛错会登记UNKNOWN。
   * 外部副作用不使用此入口，必须等provider receipt与对账能力接入后再开放。
   */
  async runAuthorizedOperation<T>(
    actor: TenantContext,
    scope: BusinessScope,
    kind: 'READ' | 'WRITE',
    operation: (permit: AuthorizedOperationContext) => Promise<T>,
  ): Promise<T> {
    if (kind !== 'READ' && kind !== 'WRITE') throw new TenantError('INVALID_INPUT');
    const lease: EffectLease = await this.barrier.acquire(
      actor,
      scope,
      kind,
      (query, blockedGrantIds) => authorizeBusinessPermit(query, actor, scope, blockedGrantIds, Date.now()),
    );
    try {
      const result = await operation({ effectId: lease.effectId, signal: lease.signal });
      await lease.complete();
      return result;
    } catch (error) {
      // 业务调用抛错不证明外部副作用未发生，必须保留UNKNOWN供后续对账。
      await lease.unknown();
      throw error;
    } finally {
      await lease.release();
    }
  }
}
