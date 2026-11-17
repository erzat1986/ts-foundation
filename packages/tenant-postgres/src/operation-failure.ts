export type AuthorizedOperationPhase = 'ACQUIRE' | 'EXECUTE' | 'COMPLETE' | 'RELEASE';
export type AuthorizedOperationOutcome = 'NOT_STARTED' | 'FAILED' | 'UNKNOWN' | 'SUCCEEDED';
export type AuthorizedOperationReason = 'ERROR' | 'CANCELLED' | 'DEADLINE';

export interface AuthorizedOperationFailure {
  readonly effectId: string | null;
  readonly cause: unknown;
  readonly phase: AuthorizedOperationPhase;
  readonly outcome: AuthorizedOperationOutcome;
  readonly cleanupErrors: readonly unknown[];
  readonly reason?: AuthorizedOperationReason;
}

const failures = new WeakMap<object, AuthorizedOperationFailure>();

export function attachAuthorizedOperationFailure(error: unknown, failure: AuthorizedOperationFailure): void {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) failures.set(error as object, failure);
}

export function getAuthorizedOperationFailure(error: unknown): AuthorizedOperationFailure | undefined {
  return error !== null && (typeof error === 'object' || typeof error === 'function')
    ? failures.get(error as object) : undefined;
}
