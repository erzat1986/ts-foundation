import { PgManagementPolicy } from './management-policy.js';
import { PgIdentityRepository } from './identity-repository.js';
import { TenantError } from '@ts-foundation/tenant-core';
import type { TransactionScope, UnitOfWork, IdentityRevalidator } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgTenantRepository } from './tenant-repository.js';
import type { TransactionQuery } from './tenant-repository.js';
export class PgUnitOfWork implements UnitOfWork {
  constructor(private readonly pool: Pool, private readonly identityRevalidator?: IdentityRevalidator) {}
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
      const result = await work({
        tenants: new PgTenantRepository(query),
        identities: new PgIdentityRepository(query, this.identityRevalidator),
        management: new PgManagementPolicy(query, this.identityRevalidator),
        appendAudit: async e => { await query('INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [e.eventId,e.aggregateId,e.aggregateVersion,e.actorId,e.action,e.requestId,e.occurredAt]); },
        appendOutbox: async e => { await query('INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at) VALUES($1,$2,$3,$4,$5,$6)', [e.eventId,e.aggregateId,e.aggregateVersion,e.type,JSON.stringify(e.payload),e.occurredAt]); },
      });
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
