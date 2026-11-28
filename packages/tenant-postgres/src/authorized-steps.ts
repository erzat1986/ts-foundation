import type { BusinessScope, TenantContext, TenantErrorCode } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { AuthorizedOperationContext, PgBusinessPermitService } from './business-permit.js';
import { getAuthorizedOperationFailure } from './operation-failure.js';
import { getPermitAcquireFailure } from './security-barrier.js';

export interface AuthorizedStepContext extends AuthorizedOperationContext { readonly stepIndex: number; }
export type AuthorizedStepResult<T> =
  | { readonly done: true; readonly value: T }
  | { readonly done: false };
export interface AuthorizedStepsOptions<T> {
  readonly actor: TenantContext;
  readonly scope: BusinessScope;
  readonly kind: 'READ' | 'WRITE';
  readonly maxSteps: number;
  readonly stepTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly step: (context: AuthorizedStepContext) => Promise<AuthorizedStepResult<T>>;
}
export type AuthorizedStepsResult<T> =
  | { readonly status: 'COMPLETED'; readonly steps: number; readonly value: T }
  | { readonly status: 'LIMIT_REACHED'; readonly steps: number };
export type AuthorizedStepFailurePhase = 'ACQUIRE' | 'EXECUTE' | 'VALIDATE' | 'COMPLETE' | 'RELEASE' | 'BETWEEN_STEPS';
export type AuthorizedStepOutcome = 'NOT_STARTED' | 'FAILED' | 'UNKNOWN' | 'SUCCEEDED';
export type AuthorizedStepFailureReason = 'ERROR' | 'CANCELLED' | 'DEADLINE' | 'INVALID_RESULT';

export class AuthorizedStepsError extends TenantError {
  constructor(
    code: TenantErrorCode,
    readonly stepIndex: number,
    readonly completedSteps: number,
    readonly effectId: string | null,
    readonly phase: AuthorizedStepFailurePhase,
    readonly outcome: AuthorizedStepOutcome,
    readonly reason: AuthorizedStepFailureReason,
    cause: unknown,
    readonly cleanupErrors: readonly unknown[] = [],
  ) {
    super(code);
    this.name = 'AuthorizedStepsError';
    this.cause = cause;
    this.autoRetry = false;
  }
  readonly autoRetry: false;
}

/**
 * 每个step使用独立许可；WRITE callback必须在resolve前完成自己的数据库事务。
 * callback只报告是否结束，不会自动重放不确定步骤，也不暴露内部授权查询。
 */
export async function runAuthorizedSteps<T>(
  service: PgBusinessPermitService,
  input: AuthorizedStepsOptions<T>,
): Promise<AuthorizedStepsResult<T>> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TenantError('INVALID_INPUT');
  let actor: TenantContext;
  let scope: BusinessScope;
  try {
    actor = input.actor;
    if (!input.scope || typeof input.scope !== 'object' || Array.isArray(input.scope)) throw new Error();
    scope = { ...input.scope };
  } catch {
    throw new TenantError('INVALID_INPUT');
  }
  const { kind, maxSteps, stepTimeoutMs = 30_000, signal, step } = input;
  if ((kind !== 'READ' && kind !== 'WRITE') || !Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 1000
    || !Number.isSafeInteger(stepTimeoutMs) || stepTimeoutMs < 1 || stepTimeoutMs > 30_000
    || typeof step !== 'function' || (signal !== undefined && !(signal instanceof AbortSignal))) {
    throw new TenantError('INVALID_INPUT');
  }
  let completedSteps = 0;
  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
    let effectId: string | null = null;
    let operationSignal: AbortSignal | undefined;
    let phase: AuthorizedStepFailurePhase = 'ACQUIRE';
    try {
      let stepResult!: AuthorizedStepResult<T>;
      await service.runAuthorizedOperation(actor, scope, kind, async permit => {
        effectId = permit.effectId;
        operationSignal = permit.signal;
        phase = 'EXECUTE';
        const result = await step({ ...permit, stepIndex });
        phase = 'VALIDATE';
        stepResult = validateStepResult<T>(result);
        phase = 'EXECUTE';
        return stepResult;
      }, { timeoutMs: stepTimeoutMs, ...(signal ? { signal } : {}) });
      completedSteps++;
      if (stepResult.done) return { status: 'COMPLETED', steps: completedSteps, value: stepResult.value };
      // 当前 step 已持久成功后，取消只阻止下一步授权，不得把本步降为 ACQUIRE 失败。
      if (signal?.aborted || operationSignal?.aborted) {
        throw new AuthorizedStepsError(
          'UNKNOWN_EFFECT', stepIndex + 1, completedSteps, effectId, 'BETWEEN_STEPS', 'SUCCEEDED',
          signal?.aborted ? 'CANCELLED' : 'DEADLINE',
          signal?.aborted ? signal.reason : operationSignal?.reason, [],
        );
      }
    } catch (error) {
      if (error instanceof AuthorizedStepsError) throw error;
      const acquireFailure = getPermitAcquireFailure(error);
      const operationFailure = getAuthorizedOperationFailure(error);
      effectId = effectId ?? operationFailure?.effectId ?? acquireFailure?.effectId ?? null;
      const lateSuccess = operationFailure?.outcome === 'SUCCEEDED' && operationFailure.phase !== 'RELEASE';
      if (lateSuccess) {
        completedSteps++;
        phase = 'BETWEEN_STEPS';
      } else if (acquireFailure) phase = 'ACQUIRE';
      else if ((phase as AuthorizedStepFailurePhase) !== 'VALIDATE' && operationFailure) phase = operationFailure.phase;
      let code: TenantErrorCode = 'UNKNOWN_EFFECT';
      if (error instanceof TenantError) code = error.code;
      else if (typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03') {
        code = 'RETRYABLE_CONFLICT';
      }
      const outcome = operationFailure?.outcome ?? (acquireFailure?.registrationAttempted || effectId !== null ? 'UNKNOWN' : 'NOT_STARTED');
      const reason = (phase as AuthorizedStepFailurePhase) === 'VALIDATE' ? 'INVALID_RESULT'
        : operationFailure?.reason ?? (signal?.aborted ? 'CANCELLED' : 'ERROR');
      const failedStepIndex = phase === 'BETWEEN_STEPS' ? completedSteps : stepIndex;
      throw new AuthorizedStepsError(code, failedStepIndex, completedSteps, effectId, phase, outcome, reason, operationFailure?.cause ?? error, operationFailure?.cleanupErrors ?? []);
    }
  }
  return { status: 'LIMIT_REACHED', steps: completedSteps };
}

function validateStepResult<T>(value: unknown): AuthorizedStepResult<T> {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TenantError('INVALID_INPUT');
  }
  const keys = Reflect.ownKeys(value);
  const done = Object.getOwnPropertyDescriptor(value, 'done');
  if (!done || !('value' in done)) throw new TenantError('INVALID_INPUT');
  if (done.value === true && keys.length === 2 && keys.includes('value')) {
    const resultValue = Object.getOwnPropertyDescriptor(value, 'value');
    if (!resultValue || !('value' in resultValue)) throw new TenantError('INVALID_INPUT');
    return { done: true, value: resultValue.value as T };
  }
  if (done.value === false && keys.length === 1 && keys[0] === 'done') return { done: false };
  throw new TenantError('INVALID_INPUT');
}
