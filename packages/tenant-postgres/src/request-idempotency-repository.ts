import { TenantError } from '@ts-foundation/tenant-core';
import type { RequestIdempotencyKey, RequestIdempotencyRepository } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';

/** Persists one mutation's replay claim and response inside the caller's PostgreSQL transaction. */
export class PgRequestIdempotencyRepository implements RequestIdempotencyRepository {
  constructor(protected readonly query: TransactionQuery) {}

  async claimIdempotency(key: RequestIdempotencyKey, inputHash: string) {
    assertIdempotencyKey(key, inputHash);
    const inserted = await this.query<{ owner_token: string }>(`INSERT INTO foundation.idempotency(subject_id,scope,operation,key,input_hash)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING owner_token::text`,
    [key.subjectId, key.scope, key.operation, key.key, inputHash]);
    if (inserted.rowCount === 1) return { status: 'CLAIMED' as const, ownerToken: inserted.rows[0]!.owner_token };
    const current = await this.query<{ input_hash: string; result_ref: string | null; state: 'PENDING' | 'COMPLETE' }>(
      'SELECT input_hash,result_ref,state FROM foundation.idempotency WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4',
      [key.subjectId, key.scope, key.operation, key.key]);
    const row = current.rows[0];
    if (!row || row.input_hash !== inputHash) throw new TenantError('IDEMPOTENCY_CONFLICT');
    if (row.state === 'COMPLETE' && row.result_ref !== null) return { status: 'COMPLETE' as const, resultRef: row.result_ref };
    return { status: 'IN_PROGRESS' as const };
  }

  async completeIdempotency(key: RequestIdempotencyKey, inputHash: string, ownerToken: string, resultRef: string): Promise<void> {
    assertIdempotencyKey(key, inputHash);
    if (!validId(ownerToken) || typeof resultRef !== 'string' || resultRef.length < 1 || resultRef.length > 2_048) {
      throw new TenantError('INVALID_INPUT');
    }
    const result = await this.query(`UPDATE foundation.idempotency SET state='COMPLETE',result_ref=$7
      WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4 AND input_hash=$5 AND owner_token::text=$6 AND state='PENDING'`,
    [key.subjectId, key.scope, key.operation, key.key, inputHash, ownerToken, resultRef]);
    if (result.rowCount !== 1) throw new TenantError('IDEMPOTENCY_CONFLICT');
  }
}

function assertIdempotencyKey(key: RequestIdempotencyKey, inputHash: string): void {
  if (!key || typeof key !== 'object' || Array.isArray(key)) throw new TenantError('INVALID_INPUT');
  validId(key.subjectId); validId(key.scope); validId(key.operation); validId(key.key);
  if (!/^[a-f0-9]{64}$/.test(inputHash)) throw new TenantError('INVALID_INPUT');
}

function validId(value: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 || value.trim() !== value) throw new TenantError('INVALID_INPUT');
  return value;
}
