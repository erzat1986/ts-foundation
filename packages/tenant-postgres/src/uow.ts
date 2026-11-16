import { TenantError } from '@ts-foundation/tenant-core';
import type { TransactionScope, UnitOfWork, IdentityRevalidator } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { createTransactionScope } from './transaction-scope.js';
import type { TransactionQuery } from './tenant-repository.js';
export class PgUnitOfWork implements UnitOfWork {
  constructor(private readonly pool: Pool, private readonly identityRevalidator?: IdentityRevalidator,
    private readonly lockTimeoutMs?: number) {
    if (lockTimeoutMs !== undefined && (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1)) throw new TenantError('INVALID_INPUT');
  }
  async transaction<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let active = true;
    let broken: Error | undefined;
    const query: TransactionQuery = async (sql, values) => {
      if (!active) throw new TenantError('TRANSACTION_CLOSED');
      return client.query(sql, values);
    };
    try {
      await client.query('BEGIN');
      if (this.lockTimeoutMs !== undefined) await client.query("SELECT set_config('lock_timeout',$1,true)", [`${this.lockTimeoutMs}ms`]);
      const result = await work(createTransactionScope(query, this.identityRevalidator));
      active = false;
      await client.query('COMMIT');
      return result;
    } catch (error) {
      active = false;
      try { await client.query('ROLLBACK'); }
      catch (rollbackError) { broken = new Error('ROLLBACK_FAILED', { cause: rollbackError }); throw new AggregateError([error, broken], 'TRANSACTION_FAILED'); }
      throw error;
    } finally {
      active = false;
      client.release(broken);
    }
  }
}
