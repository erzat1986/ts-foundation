import type { BusinessScope, TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { getPermitAcquireFailure } from './security-barrier.js';
import type { EffectLease, EffectReceipt } from './security-barrier.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { authorizeBusinessPermit } from './business-authorization.js';
import { runAuthorizedSteps as runSteps } from './authorized-steps.js';
import type { AuthorizedStepsOptions, AuthorizedStepsResult } from './authorized-steps.js';
import { runAuthorizedEffectSteps as runEffectSteps } from './authorized-effect-steps.js';
import type { AuthorizedEffectStepsOptions, AuthorizedEffectStepsResult } from './authorized-effect-steps.js';
import { attachAuthorizedOperationFailure } from './operation-failure.js';
import type { AuthorizedOperationOutcome, AuthorizedOperationPhase, AuthorizedOperationReason } from './operation-failure.js';
import { registerEffectProviders } from './effect-provider-registry.js';

export interface AuthorizedOperationContext {
  readonly effectId: string;
  readonly signal: AbortSignal;
}
export interface AuthorizedOperationOptions { readonly timeoutMs?: number; readonly signal?: AbortSignal; }
export type EffectResolution = 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
export interface ExternalEffectAdapter {
  readonly providerId: string;
  /**
   * Runs one bounded effect while its fresh permit is held. For chunks, read/build/send only
   * this chunk here; do not queue work that can outlive the returned promise.
   */
  execute(context: AuthorizedOperationContext): Promise<{ readonly receiptReference: string }>;
  /** Queries the provider's agreed acceptance point only; it must never resend the effect. */
  resolve(effectId: string, receiptReference: string | null, signal?: AbortSignal): Promise<EffectResolution>;
}
export interface AuthorizedEffectOptions { readonly signal?: AbortSignal; readonly timeoutMs?: number; }
export interface EffectRunResult { readonly status: EffectResolution; readonly effectId: string; readonly reason?: 'DEADLINE' | 'CANCELLED'; }
interface EffectRecord { id: string; state: EffectResolution | 'STARTED'; provider_id: string | null; receipt_reference: string | null; }

export class PgBusinessPermitService {
  private readonly barrier: PgSecurityBarrier;
  private readonly effectAdapters: ReadonlyMap<string, ExternalEffectAdapter>;

  constructor(private readonly pool: Pool, options: { lockTimeoutMs?: number; effectAdapters?: readonly ExternalEffectAdapter[] } = {}) {
    this.barrier = new PgSecurityBarrier(pool, options);
    const adapters = options.effectAdapters ?? [];
    if (adapters.some(adapter => !/^[A-Za-z0-9._-]{1,64}$/.test(adapter.providerId)) || new Set(adapters.map(adapter => adapter.providerId)).size !== adapters.length) throw new TenantError('INVALID_INPUT');
    this.effectAdapters = new Map(adapters.map(adapter => [adapter.providerId, adapter]));
    registerEffectProviders(this, this.effectAdapters.keys());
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
    options: AuthorizedOperationOptions = {},
  ): Promise<T> {
    const operationScope = { ...scope };
    const timeoutMs = options.timeoutMs;
    const callerSignal = options.signal;
    if (kind !== 'READ' && kind !== 'WRITE') throw new TenantError('INVALID_INPUT');
    if ((timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000))
      || (callerSignal !== undefined && !(callerSignal instanceof AbortSignal))) throw new TenantError('INVALID_INPUT');
    if (callerSignal?.aborted) throw new TenantError('UNKNOWN_EFFECT');
    let lease: EffectLease;
    try {
      lease = await this.barrier.acquire(
        actor,
        operationScope,
        kind,
        (query, blockedGrantIds) => authorizeBusinessPermit(query, actor, operationScope, blockedGrantIds, Date.now()),
      );
    } catch (error) {
      const registration = getPermitAcquireFailure(error)?.registrationAttempted ?? false;
      if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
        attachAuthorizedOperationFailure(error, { effectId: getPermitAcquireFailure(error)?.effectId ?? null, cause: error, phase: 'ACQUIRE', outcome: registration ? 'UNKNOWN' : 'NOT_STARTED', cleanupErrors: [] });
      }
      throw error;
    }
    let result: T | undefined;
    let failure: unknown;
    let hasFailure = false;
    let primaryCause: unknown;
    let failurePhase: AuthorizedOperationPhase = 'EXECUTE';
    let outcome: AuthorizedOperationOutcome = 'NOT_STARTED';
    let reason: AuthorizedOperationReason = 'ERROR';
    const cleanupErrors: unknown[] = [];
    const operationController = new AbortController();
    let interrupted = false;
    const abortOperation = (reason?: unknown): void => {
      interrupted = true;
      operationController.abort(reason);
    };
    const onLeaseAbort = (): void => abortOperation(lease.signal.reason);
    const onCallerAbort = (): void => { reason = 'CANCELLED'; abortOperation(callerSignal?.reason); };
    lease.signal.addEventListener('abort', onLeaseAbort, { once: true });
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = timeoutMs === undefined ? undefined : setTimeout(
      () => { reason = 'DEADLINE'; abortOperation(new TenantError('UNKNOWN_EFFECT')); }, timeoutMs,
    );
    try {
      if (callerSignal?.aborted) {
        failurePhase = 'ACQUIRE';
        await lease.fail();
        failure = new TenantError('UNKNOWN_EFFECT');
        primaryCause = failure;
        hasFailure = true;
        outcome = 'NOT_STARTED';
      } else {
        result = await operation({ effectId: lease.effectId, signal: operationController.signal });
        outcome = 'UNKNOWN';
        failurePhase = 'COMPLETE';
        await lease.complete();
        outcome = 'SUCCEEDED';
        if (interrupted) {
          failure = new TenantError('UNKNOWN_EFFECT');
          primaryCause = failure;
          hasFailure = true;
        }
      }
    } catch (error) {
      failure = error;
      primaryCause = error;
      hasFailure = true;
      if (outcome === 'NOT_STARTED') outcome = 'UNKNOWN';
      // 业务调用抛错不证明副作用未发生；UNKNOWN记录失败不能遮盖原始错误。
      try { await lease.unknown(); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); failure = new AggregateError([error, cleanupError], 'AUTHORIZED_OPERATION_FAILED', { cause: error }); }
    }
    if (timer !== undefined) clearTimeout(timer);
    lease.signal.removeEventListener('abort', onLeaseAbort);
    callerSignal?.removeEventListener('abort', onCallerAbort);
    try { await lease.release(); }
    catch (releaseError) {
      cleanupErrors.push(releaseError);
      if (!hasFailure) {
        failurePhase = 'RELEASE';
        primaryCause = releaseError;
        failure = releaseError;
      } else {
        failure = new AggregateError([failure, releaseError], 'AUTHORIZED_OPERATION_CLEANUP_FAILED', { cause: failure });
      }
      hasFailure = true;
    }
    if (hasFailure) {
      if (failure !== null && (typeof failure === 'object' || typeof failure === 'function')) {
        attachAuthorizedOperationFailure(failure, { effectId: lease.effectId, cause: primaryCause, phase: failurePhase, outcome, cleanupErrors, ...(reason !== 'ERROR' ? { reason } : {}) });
      }
      throw failure;
    }
    return result as T;
  }

  runAuthorizedSteps<T>(options: AuthorizedStepsOptions<T>): Promise<AuthorizedStepsResult<T>> {
    return runSteps(this, options);
  }

  runAuthorizedEffectSteps(options: AuthorizedEffectStepsOptions): Promise<AuthorizedEffectStepsResult> {
    return runEffectSteps(this, options);
  }

  async runAuthorizedEffect(actor: TenantContext, scope: BusinessScope, providerId: string, options: AuthorizedEffectOptions = {}): Promise<EffectRunResult> {
    const adapter = this.effectAdapters.get(providerId);
    const callerSignal = options.signal;
    const effectScope = { ...scope };
    const timeoutMs = options.timeoutMs;
    if (!adapter || (callerSignal !== undefined && !(callerSignal instanceof AbortSignal))
      || (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000))) throw new TenantError('INVALID_INPUT');
    if (callerSignal?.aborted) throw new TenantError('UNKNOWN_EFFECT');
    const lease: EffectLease = await this.barrier.acquire(
      actor,
      effectScope,
      'EFFECT',
      (query, blockedGrantIds) => authorizeBusinessPermit(query, actor, effectScope, blockedGrantIds, Date.now()),
      providerId,
    );
    let receipt: EffectReceipt | undefined;
    const controller = new AbortController();
    let interruptReason: 'DEADLINE' | 'CANCELLED' | undefined;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      interruptReason = 'DEADLINE';
      if (!controller.signal.aborted) controller.abort(new TenantError('UNKNOWN_EFFECT'));
    }, timeoutMs);
    const relayAbort = (signal: AbortSignal): void => { if (!controller.signal.aborted) controller.abort(signal.reason); };
    const onLeaseAbort = (): void => relayAbort(lease.signal);
    const onCallerAbort = (): void => { interruptReason = 'CANCELLED'; if (callerSignal) relayAbort(callerSignal); };
    lease.signal.addEventListener('abort', onLeaseAbort, { once: true });
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    let terminalOutcome: AuthorizedOperationOutcome = 'UNKNOWN';
    try {
      if (callerSignal?.aborted || lease.signal.aborted) {
        await lease.unknown();
        terminalOutcome = 'UNKNOWN';
        return { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) };
      }
      const result = await adapter.execute({ effectId: lease.effectId, signal: controller.signal });
      if (!result.receiptReference || result.receiptReference.length > 512) {
        await lease.unknown();
        terminalOutcome = 'UNKNOWN';
        return { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) };
      }
      receipt = { providerId, receiptReference: result.receiptReference };
      if (controller.signal.aborted) {
        await lease.unknown(receipt);
        terminalOutcome = 'UNKNOWN';
        return { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) };
      }
      const status = await adapter.resolve(lease.effectId, result.receiptReference, controller.signal);
      if (!['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(status) || controller.signal.aborted) {
        await lease.unknown(receipt);
        terminalOutcome = 'UNKNOWN';
        return { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) };
      }
      if (status === 'SUCCEEDED') { await lease.complete(receipt); terminalOutcome = 'SUCCEEDED'; }
      else if (status === 'FAILED') { await lease.fail(receipt); terminalOutcome = 'FAILED'; }
      else { await lease.unknown(receipt); terminalOutcome = 'UNKNOWN'; }
      return { status, effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) };
    } catch (error) {
      // 执行或查询抛错无法证明外部结果；留UNKNOWN并由后续reconcile查询，不重放execute。
      try { await lease.unknown(receipt); terminalOutcome = 'UNKNOWN'; }
      catch (markError) {
        attachAuthorizedOperationFailure(markError, { effectId: lease.effectId, cause: error, phase: 'COMPLETE', outcome: 'UNKNOWN', cleanupErrors: [markError] });
        throw markError;
      }
      const unknownResult: EffectRunResult = { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) };
      attachAuthorizedOperationFailure(unknownResult, { effectId: lease.effectId, cause: error, phase: 'EXECUTE', outcome: 'UNKNOWN', cleanupErrors: [], ...(interruptReason ? { reason: interruptReason } : {}) });
      return unknownResult;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      lease.signal.removeEventListener('abort', onLeaseAbort);
      callerSignal?.removeEventListener('abort', onCallerAbort);
      try { await lease.release(); }
      catch (error) {
        attachAuthorizedOperationFailure(error, { effectId: lease.effectId, cause: error, phase: 'RELEASE', outcome: terminalOutcome, cleanupErrors: [error] });
        throw error;
      }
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
