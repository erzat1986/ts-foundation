import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
export interface IdempotencyKey {
  readonly subjectId: string;
  readonly scope: string;
  readonly operation: string;
  readonly key: string;
}
const values = (k: IdempotencyKey) => [k.subjectId,k.scope,k.operation,k.key];
export type IdempotencyClaim =
  | { readonly status: 'CLAIMED'; readonly ownerToken: string }
  | { readonly status: 'IN_PROGRESS' }
  | { readonly status: 'COMPLETE'; readonly resultRef: string };
export class PgIdempotencyStore {
  constructor(private readonly pool: Pool) {}
  async claim(key: IdempotencyKey, inputHash: string): Promise<IdempotencyClaim> {
    const inserted = await this.pool.query('INSERT INTO foundation.idempotency(subject_id,scope,operation,key,input_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING owner_token', [...values(key),inputHash]);
    // 冲突等待结束后另发SELECT，使用新快照读取胜出事务。
    const current = await this.pool.query<{ input_hash: string; result_ref: string | null }>('SELECT input_hash,result_ref FROM foundation.idempotency WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4', values(key));
    const row = current.rows[0];
    if (!row || row.input_hash !== inputHash) throw new TenantError('IDEMPOTENCY_CONFLICT');
    if (inserted.rowCount === 1) return { status: 'CLAIMED', ownerToken: String(inserted.rows[0].owner_token) };
    if (row.result_ref !== null) return { status: 'COMPLETE', resultRef: row.result_ref };
    return { status: 'IN_PROGRESS' };
  }
  async complete(key: IdempotencyKey, inputHash: string, ownerToken: string, resultRef: string): Promise<void> {
    const result = await this.pool.query("UPDATE foundation.idempotency SET state='COMPLETE',result_ref=$7 WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4 AND input_hash=$5 AND owner_token::text=$6 AND (state='PENDING' OR result_ref=$7)", [...values(key),inputHash,ownerToken,resultRef]);
    if (result.rowCount !== 1) throw new TenantError('IDEMPOTENCY_CONFLICT');
  }
}
