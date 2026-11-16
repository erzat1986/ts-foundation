import type { Pool } from 'pg';
export interface IdempotencyKey {
  readonly subjectId: string;
  readonly scope: string;
  readonly operation: string;
  readonly key: string;
}
const values = (k: IdempotencyKey) => [k.subjectId,k.scope,k.operation,k.key];
export class PgIdempotencyStore {
  constructor(private readonly pool: Pool) {}
  async claim(key: IdempotencyKey, inputHash: string): Promise<{ created: boolean; resultRef: string | null }> {
    const inserted = await this.pool.query('INSERT INTO foundation.idempotency(subject_id,scope,operation,key,input_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING key', [...values(key),inputHash]);
    // 冲突等待结束后另发SELECT，使用新快照读取胜出事务。
    const current = await this.pool.query<{ input_hash: string; result_ref: string | null }>('SELECT input_hash,result_ref FROM foundation.idempotency WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4', values(key));
    const row = current.rows[0];
    if (!row || row.input_hash !== inputHash) throw new Error('IDEMPOTENCY_CONFLICT');
    return { created: inserted.rowCount === 1, resultRef: row.result_ref };
  }
  async complete(key: IdempotencyKey, inputHash: string, resultRef: string): Promise<void> {
    const result = await this.pool.query("UPDATE foundation.idempotency SET state='COMPLETE',result_ref=$6 WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4 AND input_hash=$5 AND (state='PENDING' OR result_ref=$6)", [...values(key),inputHash,resultRef]);
    if (result.rowCount !== 1) throw new Error('IDEMPOTENCY_CONFLICT');
  }
}
