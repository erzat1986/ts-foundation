import { tenantEventSchema } from '@ts-foundation/tenant-contracts';
import { TenantError } from '@ts-foundation/tenant-core';
import type { JsonValue } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';

export interface OutboxEventWrite {
  readonly eventId: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly type: string;
  readonly payload: JsonValue;
  readonly occurredAt: string;
}

/** Validate fixed-SQL event writers before inserting so malformed events cannot poison delivery. */
export async function insertValidatedOutbox(query: TransactionQuery,event: OutboxEventWrite): Promise<void> {
  const parsed = tenantEventSchema.safeParse({ schemaVersion:1,...event });
  if (!parsed.success) throw new TenantError('INVALID_INPUT');
  await query('INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
    [parsed.data.eventId,parsed.data.aggregateId,parsed.data.aggregateVersion,parsed.data.type,JSON.stringify(parsed.data.payload),parsed.data.occurredAt]);
}
