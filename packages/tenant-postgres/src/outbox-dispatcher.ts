import { tenantEventSchema } from '@ts-foundation/tenant-contracts';
import type { TenantEvent } from '@ts-foundation/tenant-contracts';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool, QueryResultRow } from 'pg';

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_PUBLISH_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_ATTEMPTS = 12;

export interface TenantEventPublisher {
  /**
   * At-least-once delivery: publish may settle after timeout if it ignores the
   * abort signal, and an expired lease can cause the same eventId to be sent
   * again. Consumers must durably deduplicate eventId atomically with their
   * business effect; cancellation is cooperative, not a fencing mechanism.
   */
  publish(event: TenantEvent, signal: AbortSignal): Promise<void>;
}

export interface PgOutboxDispatcherOptions {
  readonly pool: Pool;
  readonly publisher: TenantEventPublisher;
  readonly batchSize?: number;
  readonly leaseMs?: number;
  readonly publishTimeoutMs?: number;
  readonly maxAttempts?: number;
  readonly maxBackoffMs?: number;
}

export interface OutboxDispatchResult {
  readonly claimed: number;
  readonly delivered: number;
  readonly deferred: number;
  readonly deadLettered: number;
  readonly leaseLost: number;
}

interface OutboxRow extends QueryResultRow {
  event_id: string; aggregate_id: string; aggregate_version: string | number; type: string;
  payload: unknown; occurred_at: Date | string; attempt: number; lease_owner: string;
}

/** 固定PG outbox dispatcher：事务内领租约，事务外publish，按owner/attempt fencing回写。 */
export class PgOutboxDispatcher {
  constructor(private readonly options: PgOutboxDispatcherOptions) {
    const { pool,publisher,batchSize=DEFAULT_BATCH_SIZE,leaseMs=DEFAULT_LEASE_MS,
      publishTimeoutMs=DEFAULT_PUBLISH_TIMEOUT_MS,maxAttempts=DEFAULT_MAX_ATTEMPTS,maxBackoffMs=300_000 } = options;
    if (!pool || typeof pool.connect !== 'function' || !publisher || typeof publisher.publish !== 'function'
      || !integerInRange(batchSize,1,50) || !integerInRange(leaseMs,100,86_400_000)
      || !integerInRange(publishTimeoutMs,1,leaseMs-1) || !integerInRange(maxAttempts,1,100)
      || !integerInRange(maxBackoffMs,100,86_400_000)) throw new TenantError('INVALID_INPUT');
  }

  async dispatchBatch(owner: string): Promise<OutboxDispatchResult> {
    if (!isIdentifier(owner)) throw new TenantError('INVALID_INPUT');
    const rows = await this.claim(owner);
    const result = { claimed:rows.length,delivered:0,deferred:0,deadLettered:0,leaseLost:0 };
    const outcomes = await Promise.all(rows.map(row => this.dispatchRow(row)));
    for (const outcome of outcomes) result[outcome]++;
    return Object.freeze(result);
  }

  private async dispatchRow(row: OutboxRow): Promise<'delivered' | 'deferred' | 'deadLettered' | 'leaseLost'> {
      const parsed = tenantEventSchema.safeParse({ schemaVersion:1,eventId:row.event_id,aggregateId:row.aggregate_id,
        aggregateVersion:Number(row.aggregate_version),type:row.type,payload:row.payload,occurredAt:timestamp(row.occurred_at) });
      if (!parsed.success) {
        const saved = await this.fail(row,'INVALID_EVENT');
        if (!saved) return 'leaseLost';
        return saved === 'DEAD_LETTERED' ? 'deadLettered' : 'deferred';
      }
      try {
        await this.publishWithTimeout(parsed.data);
      } catch {
        const saved = await this.fail(row,'DELIVERY_FAILED');
        if (!saved) return 'leaseLost';
        return saved === 'DEAD_LETTERED' ? 'deadLettered' : 'deferred';
      }
      return await this.acknowledge(row) ? 'delivered' : 'leaseLost';
  }

  private async claim(owner: string): Promise<OutboxRow[]> {
    const client = await this.options.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await client.query<OutboxRow>(`WITH ready AS (
        SELECT event_id FROM foundation.outbox
        WHERE delivered_at IS NULL AND dead_lettered_at IS NULL AND available_at<=clock_timestamp()
          AND (lease_until IS NULL OR lease_until<=clock_timestamp())
        ORDER BY available_at,occurred_at,event_id LIMIT $1 FOR UPDATE SKIP LOCKED
      ) UPDATE foundation.outbox o SET lease_owner=$2,lease_until=clock_timestamp()+$3*interval '1 millisecond',attempt=o.attempt+1
        FROM ready WHERE o.event_id=ready.event_id
        RETURNING o.event_id,o.aggregate_id,o.aggregate_version,o.type,o.payload,o.occurred_at,o.attempt,o.lease_owner`,
      [this.options.batchSize ?? DEFAULT_BATCH_SIZE,owner,this.options.leaseMs ?? DEFAULT_LEASE_MS]);
      await client.query('COMMIT');
      return result.rows;
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch (rollbackError) {
        broken=new Error('OUTBOX_CLAIM_ROLLBACK_FAILED',{ cause:rollbackError });
        throw new AggregateError([error,broken],'OUTBOX_CLAIM_FAILED');
      }
      throw error;
    } finally { client.release(broken); }
  }

  private async publishWithTimeout(event: TenantEvent): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('OUTBOX_PUBLISH_TIMEOUT')),
      this.options.publishTimeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS);
    try {
      await Promise.race([
        this.options.publisher.publish(event,controller.signal),
        new Promise<never>((_resolve,reject) => controller.signal.addEventListener('abort',() => reject(controller.signal.reason),{ once:true })),
      ]);
    } finally { clearTimeout(timeout); }
  }

  private async acknowledge(row: OutboxRow): Promise<boolean> {
    const result = await this.options.pool.query(`UPDATE foundation.outbox SET delivered_at=clock_timestamp(),lease_owner=NULL,lease_until=NULL,last_failure_code=NULL
      WHERE event_id=$1 AND delivered_at IS NULL AND dead_lettered_at IS NULL AND lease_owner=$2 AND attempt=$3 AND lease_until>clock_timestamp()`,
    [row.event_id,row.lease_owner,row.attempt]);
    return result.rowCount === 1;
  }

  private async fail(row: OutboxRow, code: 'DELIVERY_FAILED' | 'INVALID_EVENT'): Promise<'DEFERRED' | 'DEAD_LETTERED' | false> {
    const maxAttempts=this.options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const dead=row.attempt>=maxAttempts;
    const base=Math.min(this.options.maxBackoffMs ?? 300_000,1_000*2**Math.min(row.attempt-1,18));
    const jitter=Math.floor(base*0.2*Math.random());
    const changed=await this.options.pool.query(`UPDATE foundation.outbox SET lease_owner=NULL,lease_until=NULL,last_failure_code=$4,
      available_at=CASE WHEN $5 THEN available_at ELSE clock_timestamp()+$6*interval '1 millisecond' END,
      dead_lettered_at=CASE WHEN $5 THEN clock_timestamp() ELSE NULL END
      WHERE event_id=$1 AND delivered_at IS NULL AND dead_lettered_at IS NULL AND lease_owner=$2 AND attempt=$3 AND lease_until>clock_timestamp()`,
    [row.event_id,row.lease_owner,row.attempt,code,dead,base+jitter]);
    if (changed.rowCount!==1) return false;
    return dead ? 'DEAD_LETTERED' : 'DEFERRED';
  }
}

function integerInRange(value:number,min:number,max:number):boolean{return Number.isSafeInteger(value)&&value>=min&&value<=max;}
function isIdentifier(value:unknown):value is string{return typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);}
function timestamp(value:Date|string):string{const date=value instanceof Date?value:new Date(value);return Number.isFinite(date.getTime())?date.toISOString():(typeof value==='string'?value:'invalid-timestamp');}
