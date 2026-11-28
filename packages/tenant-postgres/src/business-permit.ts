import type { BusinessScope, ResolvedRoute, TenantContext } from '@ts-foundation/tenant-core';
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
import { resolveRoute } from './route-resolver.js';
import type { RouteRequest } from './route-resolver.js';
import { issueRouteHandle, releaseRouteHandle } from './route-handle.js';
import type { RouteHandle } from './route-handle.js';

export interface AuthorizedOperationContext {
  readonly effectId: string;
  readonly signal: AbortSignal;
  readonly routeHandle?: RouteHandle;
  readonly routeVersion?: number;
}
export interface AuthorizedOperationOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** 宿主按操作配置模块和别名，租户始终来自授权目标。 */
  readonly route?: Omit<RouteRequest, 'tenantId'>;
}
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
export interface EffectRunResult { readonly status: EffectResolution; readonly effectId: string; readonly reason?: 'DEADLINE' | 'CANCELLED'; readonly cleanupFailed?: true; }
interface EffectRecord { id: string; state: EffectResolution | 'STARTED'; provider_id: string | null; receipt_reference: string | null; }

export class PgBusinessPermitService {
  private readonly barrier: PgSecurityBarrier;
  private readonly effectAdapters: ReadonlyMap<string, ExternalEffectAdapter>;

  constructor(private readonly pool: Pool, options: { lockTimeoutMs?: number; effectAdapters?: readonly ExternalEffectAdapter[] } = {}) {
    if (!pool || typeof pool.connect !== 'function' || !options
      || options.lockTimeoutMs !== undefined && (!Number.isSafeInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 1)
      || options.effectAdapters !== undefined && !Array.isArray(options.effectAdapters)) throw new TenantError('INVALID_INPUT');
    this.barrier = new PgSecurityBarrier(pool, options);
    const adapters = options.effectAdapters ?? [];
    if (adapters.some(adapter => !adapter || typeof adapter !== 'object'
      || typeof adapter.providerId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(adapter.providerId)
      || typeof adapter.execute !== 'function' || typeof adapter.resolve !== 'function')
      || new Set(adapters.map(adapter => adapter.providerId)).size !== adapters.length) throw new TenantError('INVALID_INPUT');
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
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TenantError('INVALID_INPUT');
    const operationScope = { ...scope };
    const timeoutMs = options.timeoutMs;
    const callerSignal = options.signal;
    if (kind !== 'READ' && kind !== 'WRITE') throw new TenantError('INVALID_INPUT');
    if ((timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000))
      || (callerSignal !== undefined && !(callerSignal instanceof AbortSignal))) throw new TenantError('INVALID_INPUT');
    if (callerSignal?.aborted) throw new TenantError('UNKNOWN_EFFECT');
    const routeRequest = options.route === undefined ? undefined : { ...options.route, tenantId: operationScope.targetTenantId };
    let route: ResolvedRoute | undefined;
    let lease: EffectLease;
    try {
      lease = await this.barrier.acquire(
        actor,
        operationScope,
        kind,
        async (query, blockedGrantIds) => {
          const snapshot = await authorizeBusinessPermit(query, actor, operationScope, blockedGrantIds, Date.now());
          if (!routeRequest) return snapshot;
          route = await resolveRoute(query, routeRequest);
          return { ...snapshot, routeVersion: route.version, routeId: route.routeId, routeSourceId: route.sourceId };
        },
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
    let callbackCompleted = false;
    const cleanupErrors: unknown[] = [];
    const operationController = new AbortController();
    const abortOperation = (reason?: unknown): void => {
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
        const permit: { effectId: string; signal: AbortSignal; routeHandle?: RouteHandle; routeVersion?: number } = {
          effectId: lease.effectId, signal: operationController.signal,
        };
        const routeHandle = route ? issueRouteHandle(permit, route) : undefined;
        try {
          if (routeHandle && route) {
            permit.routeHandle = routeHandle;
            permit.routeVersion = route.version;
          }
          result = await operation(routeHandle ? Object.freeze(permit) : permit);
          callbackCompleted = true;
        } finally {
          if (routeHandle) releaseRouteHandle(routeHandle);
        }
        outcome = 'UNKNOWN';
        failurePhase = 'COMPLETE';
        await lease.complete();
        outcome = 'SUCCEEDED';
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
    let releaseFailed = false;
    try { await lease.release(); }
    catch (releaseError) {
      releaseFailed = true;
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
    if (failurePhase === 'COMPLETE' && callbackCompleted) {
      // 必须先释放lease占用的连接，再从pool独立读取；否则max=1时会自锁。
      try {
        const durable = await this.pool.query<{ state: string }>('SELECT state FROM foundation.security_effect WHERE id=$1', [lease.effectId]);
        if (durable.rows[0]?.state === 'SUCCEEDED') {
          outcome = 'SUCCEEDED';
          if (!releaseFailed) { hasFailure = false; failure = undefined; }
        }
      } catch { /* 无法读取到确定终态时，保留UNKNOWN并要求调用方对账。 */ }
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
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TenantError('INVALID_INPUT');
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
    let result: EffectRunResult | undefined;
    try {
      if (callerSignal?.aborted || lease.signal.aborted) {
        await lease.unknown();
        terminalOutcome = 'UNKNOWN';
        return (result = { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) });
      }
      const providerResult: unknown = await adapter.execute({ effectId: lease.effectId, signal: controller.signal });
      const receiptReference = readReceiptReference(providerResult);
      if (receiptReference === null) {
        await lease.unknown();
        terminalOutcome = 'UNKNOWN';
        return (result = { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) });
      }
      receipt = { providerId, receiptReference };
      if (controller.signal.aborted) {
        await lease.unknown(receipt);
        terminalOutcome = 'UNKNOWN';
        return (result = { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) });
      }
      const status = await adapter.resolve(lease.effectId, receiptReference, controller.signal);
      if (!['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(status) || controller.signal.aborted) {
        await lease.unknown(receipt);
        terminalOutcome = 'UNKNOWN';
        return (result = { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) });
      }
      if (status === 'SUCCEEDED') { await lease.complete(receipt); terminalOutcome = 'SUCCEEDED'; }
      else if (status === 'FAILED') { await lease.fail(receipt); terminalOutcome = 'FAILED'; }
      else { await lease.unknown(receipt); terminalOutcome = 'UNKNOWN'; }
      return (result = { status, effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) });
    } catch (error) {
      // 执行或查询抛错无法证明外部结果；留UNKNOWN并由后续reconcile查询，不重放execute。
      try { await lease.unknown(receipt); terminalOutcome = 'UNKNOWN'; }
      catch (markError) {
        attachAuthorizedOperationFailure(markError, { effectId: lease.effectId, cause: error, phase: 'COMPLETE', outcome: 'UNKNOWN', cleanupErrors: [markError] });
        throw markError;
      }
      const unknownResult: EffectRunResult = { status: 'UNKNOWN', effectId: lease.effectId, ...(interruptReason ? { reason: interruptReason } : {}) };
      attachAuthorizedOperationFailure(unknownResult, { effectId: lease.effectId, cause: error, phase: 'EXECUTE', outcome: 'UNKNOWN', cleanupErrors: [], ...(interruptReason ? { reason: interruptReason } : {}) });
      return (result = unknownResult);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      lease.signal.removeEventListener('abort', onLeaseAbort);
      callerSignal?.removeEventListener('abort', onCallerAbort);
      try { await lease.release(); }
      catch (error) {
        const failure = { effectId: lease.effectId, cause: error, phase: 'RELEASE' as const, outcome: terminalOutcome, cleanupErrors: [error] };
        if (result && (terminalOutcome === 'SUCCEEDED' || terminalOutcome === 'FAILED')) {
          Object.defineProperty(result, 'cleanupFailed', { value: true, enumerable: true });
          attachAuthorizedOperationFailure(result, failure);
        } else {
          attachAuthorizedOperationFailure(error, failure);
          throw error;
        }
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
    try {
      const candidate: unknown = await adapter.resolve(effectId, effect.receipt_reference);
      resolution = candidate === 'SUCCEEDED' || candidate === 'FAILED' || candidate === 'UNKNOWN' ? candidate : 'UNKNOWN';
    }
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

function readReceiptReference(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, 'receiptReference');
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'string'
      || descriptor.value.length < 1 || descriptor.value.length > 512) return null;
    return descriptor.value;
  } catch { return null; }
}
