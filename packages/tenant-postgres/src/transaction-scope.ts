import type { IdentityRevalidator, TransactionScope } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';
import { PgTenantRepository } from './tenant-repository.js';
import { PgIdentityRepository } from './identity-repository.js';
import { PgManagementPolicy } from './management-policy.js';
import { PgBusinessGrantRepository } from './business-grant-repository.js';

export function createTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): TransactionScope {
  return {
    tenants: new PgTenantRepository(query),
    identities: new PgIdentityRepository(query, revalidate),
    businessGrants: new PgBusinessGrantRepository(query),
    management: new PgManagementPolicy(query, revalidate),
    appendAudit: async event => {
      await query('INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [event.eventId,event.aggregateId,event.aggregateVersion,event.actorId,event.action,event.requestId,event.occurredAt]);
    },
    appendOutbox: async event => {
      await query('INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at) VALUES($1,$2,$3,$4,$5,$6)', [event.eventId,event.aggregateId,event.aggregateVersion,event.type,JSON.stringify(event.payload),event.occurredAt]);
    },
  };
}
