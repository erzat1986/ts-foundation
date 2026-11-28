export interface RequestIdempotencyKey {
  readonly subjectId: string;
  readonly scope: string;
  readonly operation: string;
  readonly key: string;
}

export type RequestIdempotencyClaim =
  | { readonly status: 'CLAIMED'; readonly ownerToken: string }
  | { readonly status: 'IN_PROGRESS' }
  | { readonly status: 'COMPLETE'; readonly resultRef: string };

/**
 * Transaction-scoped replay storage shared by synchronous tenant mutations.
 *
 * Contract: a key is bound to its first inputHash. Reusing it with a different
 * hash MUST reject with TenantError('IDEMPOTENCY_CONFLICT'); it must never be
 * reported as IN_PROGRESS or COMPLETE. COMPLETE is only a replay of the same
 * hash, and CLAIMED grants one opaque owner token for that exact request.
 *
 * IN_PROGRESS means the same hash has an unfinished claim. Callers must keep
 * their existing conflict/retry response and must not treat it as success.
 * This port has no expiry or ownership-transfer operation: even if an adapter
 * observes a stale persisted PENDING row, it MUST keep returning IN_PROGRESS
 * and leave recovery to explicit maintenance outside this interface. Adapters
 * should claim and complete in one transaction so an abandoned claim is not
 * committed as stale state.
 */
export interface RequestIdempotencyRepository {
  claimIdempotency(key: RequestIdempotencyKey, inputHash: string): Promise<RequestIdempotencyClaim>;
  /** Completes only the matching key, hash, and claim owner; mismatches reject with IDEMPOTENCY_CONFLICT. */
  completeIdempotency(key: RequestIdempotencyKey, inputHash: string, ownerToken: string, resultRef: string): Promise<void>;
}
