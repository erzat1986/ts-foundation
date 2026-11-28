import type { BusinessScope, TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { PgBusinessPermitService } from './business-permit.js';
import { getPermitAcquireFailure } from './security-barrier.js';
import { getAuthorizedOperationFailure } from './operation-failure.js';
import { isRegisteredEffectProvider } from './effect-provider-registry.js';

export interface AuthorizedEffectStepsOptions {
  readonly actor: TenantContext;
  readonly scope: BusinessScope;
  readonly providers: readonly string[];
  readonly stepTimeoutMs?: number;
  readonly signal?: AbortSignal;
}
export type AuthorizedEffectStepsResult = { readonly status: 'COMPLETED'; readonly steps: number };
export type AuthorizedEffectStepPhase = 'ACQUIRE' | 'EXECUTE' | 'COMPLETE' | 'RELEASE' | 'BETWEEN_STEPS';
export type AuthorizedEffectStepReason = 'ERROR' | 'CANCELLED' | 'DEADLINE';

export class AuthorizedEffectStepsError extends TenantError {
  constructor(
    code: ConstructorParameters<typeof TenantError>[0],
    readonly stepIndex: number,
    readonly completedSteps: number,
    readonly effectId: string | null,
    readonly phase: AuthorizedEffectStepPhase,
    readonly outcome: 'NOT_STARTED' | 'FAILED' | 'UNKNOWN' | 'SUCCEEDED',
    readonly reason: AuthorizedEffectStepReason,
    cause: unknown,
    readonly cleanupErrors: readonly unknown[] = [],
  ) {
    super(code);
    this.name = 'AuthorizedEffectStepsError';
    this.cause = cause;
    this.autoRetry = false;
  }
  readonly autoRetry: false;
}

export async function runAuthorizedEffectSteps(
  service: PgBusinessPermitService,
  input: AuthorizedEffectStepsOptions,
): Promise<AuthorizedEffectStepsResult> {
  if (typeof input !== 'object' || input === null || typeof input.scope !== 'object' || input.scope === null) throw new TenantError('INVALID_INPUT');
  const actor = input.actor;
  const { targetTenantId, resource, action } = input.scope;
  if (typeof targetTenantId !== 'string' || targetTenantId.length < 1 || targetTenantId.length > 128
    || typeof resource !== 'string' || resource.length < 1 || resource === '*'
    || typeof action !== 'string' || action.length < 1 || action === '*') throw new TenantError('INVALID_INPUT');
  const scope = { targetTenantId, resource, action };
  const providers = Array.isArray(input.providers) ? [...input.providers] : [];
  const stepTimeoutMs = input.stepTimeoutMs ?? 30_000;
  const callerSignal = input.signal;
  if (providers.length < 1 || providers.length > 1000
    || providers.some(providerId => typeof providerId !== 'string' || !isRegisteredEffectProvider(service, providerId))
    || !Number.isSafeInteger(stepTimeoutMs) || stepTimeoutMs < 1 || stepTimeoutMs > 30_000
    || (callerSignal !== undefined && !(callerSignal instanceof AbortSignal))) throw new TenantError('INVALID_INPUT');
  if (callerSignal?.aborted) throw new AuthorizedEffectStepsError('UNKNOWN_EFFECT', 0, 0, null, 'ACQUIRE', 'NOT_STARTED', 'CANCELLED', callerSignal.reason);

  let completedSteps = 0;
  for (let stepIndex = 0; stepIndex < providers.length; stepIndex++) {
    if (callerSignal?.aborted) throw new AuthorizedEffectStepsError('UNKNOWN_EFFECT', stepIndex, completedSteps, null, 'ACQUIRE', 'NOT_STARTED', 'CANCELLED', callerSignal.reason);
    let reason: AuthorizedEffectStepReason = 'ERROR';
    const onAbort = (): void => { reason = 'CANCELLED'; };
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    let effectId: string | null = null;
    let phase: AuthorizedEffectStepPhase = 'ACQUIRE';
    try {
      phase = 'EXECUTE';
      const result = await service.runAuthorizedEffect(actor, scope, providers[stepIndex]!, { timeoutMs: stepTimeoutMs, ...(callerSignal ? { signal: callerSignal } : {}) });
      effectId = result.effectId;
      if (result.status !== 'SUCCEEDED') {
        const effectFailure = getAuthorizedOperationFailure(result);
        throw new AuthorizedEffectStepsError('UNKNOWN_EFFECT', stepIndex, completedSteps, effectId, effectFailure?.phase ?? 'EXECUTE', effectFailure?.outcome ?? result.status,
          result.reason ?? effectFailure?.reason ?? (reason === 'ERROR' ? 'ERROR' : reason), effectFailure?.cause ?? callerSignal?.reason, effectFailure?.cleanupErrors);
      }
      completedSteps++;
      if (result.cleanupFailed) {
        const effectFailure = getAuthorizedOperationFailure(result);
        throw new AuthorizedEffectStepsError('UNKNOWN_EFFECT', stepIndex, completedSteps, effectId, 'RELEASE', 'SUCCEEDED', 'ERROR',
          effectFailure?.cause, effectFailure?.cleanupErrors);
      }
      const stopReason = result.reason ?? (callerSignal?.aborted ? 'CANCELLED' : undefined);
      if (stopReason && stepIndex + 1 < providers.length) {
        throw new AuthorizedEffectStepsError('UNKNOWN_EFFECT', stepIndex + 1, completedSteps, effectId, 'BETWEEN_STEPS', 'SUCCEEDED', stopReason, callerSignal?.reason);
      }
    } catch (error) {
      if (error instanceof AuthorizedEffectStepsError) throw error;
      const acquireFailure = getPermitAcquireFailure(error);
      const operationFailure = getAuthorizedOperationFailure(error);
      effectId = effectId ?? operationFailure?.effectId ?? acquireFailure?.effectId ?? null;
      const code = error instanceof TenantError ? error.code
        : typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03' ? 'RETRYABLE_CONFLICT' : 'UNKNOWN_EFFECT';
      const outcome = operationFailure?.outcome ?? (acquireFailure ? (acquireFailure.registrationAttempted ? 'UNKNOWN' : 'NOT_STARTED') : (effectId ? 'UNKNOWN' : 'NOT_STARTED'));
      const failurePhase = operationFailure?.phase ?? (acquireFailure ? 'ACQUIRE' : phase);
      if (operationFailure?.outcome === 'SUCCEEDED' && operationFailure.phase !== 'RELEASE') completedSteps++;
      throw new AuthorizedEffectStepsError(code, stepIndex, completedSteps, effectId, failurePhase,
        outcome, operationFailure?.reason ?? (reason === 'ERROR' ? (callerSignal?.aborted ? 'CANCELLED' : 'ERROR') : reason), operationFailure?.cause ?? error,
        operationFailure?.cleanupErrors);
    } finally {
      callerSignal?.removeEventListener('abort', onAbort);
    }
  }
  return { status: 'COMPLETED', steps: completedSteps };
}
