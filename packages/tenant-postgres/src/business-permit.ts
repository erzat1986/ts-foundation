import type { BusinessScope, TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import type { EffectLease, EffectReceipt } from './security-barrier.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { authorizeBusinessPermit } from './business-authorization.js';

export interface AuthorizedOperationContext {
  readonly effectId: string;
  readonly signal: AbortSignal;
}
export type EffectResolution = 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
export interface ExternalEffectAdapter {
  readonly providerId: string;
  execute(context: AuthorizedOperationContext): Promise<{ readonly receiptReference: string }>;
  resolve(effectId: string, receiptReference: string | null): Promise<EffectResolution>;
}
export interface EffectRunResult { readonly status: EffectResolution; readonly effectId: string; }
interface EffectRecord { id: string; state: EffectResolution | 'STARTED'; provider_id: string | null; receipt_reference: string | null; }

export class PgBusinessPermitService {
  private readonly barrier: PgSecurityBarrier;
  private readonly effectAdapters: ReadonlyMap<string, ExternalEffectAdapter>;

  constructor(private readonly pool: Pool, options: { lockTimeoutMs?: number; effectAdapters?: readonly ExternalEffectAdapter[] } = {}) {
    this.barrier = new PgSecurityBarrier(pool, options);
    const adapters = options.effectAdapters ?? [];
    if (adapters.some(adapter => !/^[A-Za-z0-9._-]{1,64}$/.test(adapter.providerId)) || new Set(adapters.map(adapter => adapter.providerId)).size !== adapters.length) throw new TenantError('INVALID_INPUT');
    this.effectAdapters = new Map(adapters.map(adapter => [adapter.providerId, adapter]));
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

  async runAuthorizedEffect(actor: TenantContext, scope: BusinessScope, providerId: string): Promise<EffectRunResult> {
    const adapter = this.effectAdapters.get(providerId);
    if (!adapter) throw new TenantError('INVALID_INPUT');
    const lease: EffectLease = await this.barrier.acquire(
      actor,
      scope,
      'EFFECT',
      (query, blockedGrantIds) => authorizeBusinessPermit(query, actor, scope, blockedGrantIds, Date.now()),
      providerId,
    );
    let receipt: EffectReceipt | undefined;
    try {
      const result = await adapter.execute({ effectId: lease.effectId, signal: lease.signal });
      if (!result.receiptReference || result.receiptReference.length > 512) {
        await lease.unknown();
        return { status: 'UNKNOWN', effectId: lease.effectId };
      }
      receipt = { providerId, receiptReference: result.receiptReference };
      const status = await adapter.resolve(lease.effectId, result.receiptReference);
      if (status === 'SUCCEEDED') await lease.complete(receipt);
      else if (status === 'FAILED') await lease.fail(receipt);
      else await lease.unknown(receipt);
      return { status, effectId: lease.effectId };
    } catch {
      // 执行或查询抛错无法证明外部结果；留UNKNOWN并由后续reconcile查询，不重放execute。
      await lease.unknown(receipt);
      return { status: 'UNKNOWN', effectId: lease.effectId };
    } finally {
      await lease.release();
    }
  }

  async reconcileEffect(effectId: string): Promise<EffectRunResult> {
    const result = await this.pool.query<EffectRecord>(
      'SELECT id,state,provider_id,receipt_reference FROM foundation.security_effect WHERE id=$1',
      [effectId],
    );
    const effect = result.rows[0];
    if (!effect) throw new TenantError('NOT_FOUND');
    if (effect.state === 'SUCCEEDED' || effect.state === 'FAILED') return { status: effect.state, effectId };
    const adapter = effect.provider_id ? this.effectAdapters.get(effect.provider_id) : undefined;
    if (!adapter) return { status: 'UNKNOWN', effectId };
    let resolution: EffectResolution;
    try { resolution = await adapter.resolve(effectId, effect.receipt_reference); }
    catch { resolution = 'UNKNOWN'; }
    const updated = await this.pool.query<EffectRecord>(
      "UPDATE foundation.security_effect SET state=$2 WHERE id=$1 AND state IN ('STARTED','UNKNOWN') RETURNING id,state,provider_id,receipt_reference",
      [effectId, resolution],
    );
    if (updated.rows[0]) {
      const state = updated.rows[0].state;
      return { status: state === 'SUCCEEDED' || state === 'FAILED' ? state : 'UNKNOWN', effectId };
    }
    const current = await this.pool.query<EffectRecord>(
      'SELECT id,state,provider_id,receipt_reference FROM foundation.security_effect WHERE id=$1',
      [effectId],
    );
    const state = current.rows[0]?.state;
    return { status: state === 'SUCCEEDED' || state === 'FAILED' ? state : 'UNKNOWN', effectId };
  }

}
