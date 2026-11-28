import { createHash } from 'node:crypto';
import { tenantEventSchema } from '@ts-foundation/tenant-contracts';
import type { TenantEvent } from '@ts-foundation/tenant-contracts';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool, QueryConfig, QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';

export type TenantEventApply = (event: TenantEvent, query: TransactionQuery) => Promise<void>;
export type TenantEventConsumeResult = 'APPLIED' | 'STALE' | 'DUPLICATE';

export interface PgTenantEventConsumerOptions {
  readonly pool: Pool;
  readonly consumerId: string;
  /** Apply only database-local effects here; remote effects must be written to an idempotent outbox. */
  readonly apply: TenantEventApply;
}

interface WatermarkRow extends QueryResultRow { highest_version: number; }
interface InboxRow extends QueryResultRow { event_hash: string; aggregate_id: string; aggregate_version: number; }

/** Transactional inbox + aggregate watermark for at-least-once, possibly out-of-order delivery. */
export class PgTenantEventConsumer {
  constructor(private readonly options: PgTenantEventConsumerOptions) {
    if (!options.pool || typeof options.pool.connect !== 'function' || !isIdentifier(options.consumerId)
      || typeof options.apply !== 'function') throw new TenantError('INVALID_INPUT');
  }

  async consume(input: unknown): Promise<TenantEventConsumeResult> {
    const parsed = tenantEventSchema.safeParse(input);
    if (!parsed.success) throw new TenantError('INVALID_INPUT');
    // Clone/freeze before the first await so callers cannot mutate the data after its hash is computed.
    const event = deepFreeze(JSON.parse(JSON.stringify(parsed.data)) as TenantEvent);
    const eventHash = hashEvent(event);
    const client = await this.options.pool.connect();
    let broken: Error | undefined;
    let commitAttempted = false;
    const commit = async (): Promise<void> => {
      // COMMIT errors have an ambiguous outcome: the server may have committed
      // before its acknowledgement was lost, so never reuse this connection.
      commitAttempted = true;
      await client.query('COMMIT');
    };
    try {
      await client.query('BEGIN');
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await client.query(`INSERT INTO foundation.event_consumer_watermark(consumer_id,aggregate_id,highest_version)
        VALUES($1,$2,0) ON CONFLICT(consumer_id,aggregate_id) DO NOTHING`, [this.options.consumerId,event.aggregateId]);
      const watermark = (await client.query<WatermarkRow>(`SELECT highest_version FROM foundation.event_consumer_watermark
        WHERE consumer_id=$1 AND aggregate_id=$2 FOR UPDATE`, [this.options.consumerId,event.aggregateId])).rows[0];
      if (!watermark) throw new TenantError('CONFLICT');

      const existing = (await client.query<InboxRow>(`SELECT event_hash,aggregate_id,aggregate_version
        FROM foundation.event_consumer_inbox WHERE consumer_id=$1 AND event_id=$2`,
      [this.options.consumerId,event.eventId])).rows[0];
      if (existing) {
        if (existing.event_hash !== eventHash || existing.aggregate_id !== event.aggregateId
          || Number(existing.aggregate_version) !== event.aggregateVersion) throw new TenantError('IDEMPOTENCY_CONFLICT');
        await commit();
        return 'DUPLICATE';
      }

      const currentVersion = Number(watermark.highest_version);
      if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) throw new TenantError('CONFLICT');
      if (event.aggregateVersion <= currentVersion) {
        await this.recordInbox(client.query.bind(client), event, eventHash, 'STALE');
        await commit();
        return 'STALE';
      }
      if (event.aggregateVersion !== currentVersion + 1) {
        // 不跨过版本缺口，等缺失事件应用后再重投当前事件。
        throw new TenantError('CONFLICT');
      }

      let applyOpen = true;
      const pending = new Set<Promise<unknown>>();
      const applyQuery: TransactionQuery = async <R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) => {
        if (!applyOpen || isTransactionControlStatement(sql)) throw new TenantError('INVALID_INPUT');
        // 扩展协议限制单条语句，避免一个SQL字符串夹带第二条事务控制命令。
        const config: QueryConfig<unknown[]> & { queryMode: 'extended' } = {
          text: sql,
          ...(values === undefined ? {} : { values }),
          queryMode: 'extended',
        };
        const request = client.query<R, unknown[]>(config);
        pending.add(request);
        try { return await request; }
        finally { pending.delete(request); }
      };
      try { await this.options.apply(event, applyQuery); }
      finally { applyOpen = false; }
      if (pending.size) await Promise.all([...pending]);
      const updated = await client.query(`UPDATE foundation.event_consumer_watermark SET highest_version=$3,updated_at=clock_timestamp()
        WHERE consumer_id=$1 AND aggregate_id=$2 AND highest_version=$4`,
      [this.options.consumerId,event.aggregateId,event.aggregateVersion,currentVersion]);
      if (updated.rowCount !== 1) throw new TenantError('CONFLICT');
      await this.recordInbox(client.query.bind(client), event, eventHash, 'APPLIED');
      await commit();
      return 'APPLIED';
    } catch (error) {
      if (commitAttempted) {
        broken = error instanceof Error ? error : new Error('EVENT_COMMIT_OUTCOME_UNKNOWN', { cause: error });
        throw error;
      }
      try { await client.query('ROLLBACK'); }
      catch (rollbackError) {
        broken = new Error('EVENT_CONSUMER_ROLLBACK_FAILED', { cause: rollbackError });
        throw new AggregateError([error,broken], 'EVENT_CONSUME_FAILED');
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  private async recordInbox(query: TransactionQuery, event: TenantEvent, eventHash: string, disposition: 'APPLIED' | 'STALE'): Promise<void> {
    await query(`INSERT INTO foundation.event_consumer_inbox(consumer_id,event_id,aggregate_id,aggregate_version,event_hash,disposition)
      VALUES($1,$2,$3,$4,$5,$6)`,
    [this.options.consumerId,event.eventId,event.aggregateId,event.aggregateVersion,eventHash,disposition]);
  }
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
}

function isTransactionControlStatement(sql: string): boolean {
  const words: string[] = [];
  let index = 0;
  while (index < sql.length && words.length < 5) {
    while (index < sql.length) {
      if (/\s/.test(sql[index]!)) { index++; continue; }
      if (sql.startsWith('--', index)) {
        const newline = sql.indexOf('\n', index + 2);
        index = newline < 0 ? sql.length : newline + 1;
        continue;
      }
      if (sql.startsWith('/*', index)) {
        index += 2;
        let depth = 1;
        while (index < sql.length && depth > 0) {
          if (sql.startsWith('/*', index)) { depth++; index += 2; }
          else if (sql.startsWith('*/', index)) { depth--; index += 2; }
          else index++;
        }
        continue;
      }
      break;
    }
    const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(index));
    if (!match) break;
    words.push(match[0]!.toUpperCase());
    index += match[0]!.length;
  }
  if (['BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE'].includes(words[0] ?? '') ||
    words[0] === 'PREPARE' && words[1] === 'TRANSACTION') return true;
  return words[0] === 'SET' && (
    words[1] === 'TRANSACTION' ||
    (words[1] === 'LOCAL' || words[1] === 'SESSION') && words[2] === 'TRANSACTION' ||
    words[1] === 'SESSION' && words[2] === 'CHARACTERISTICS' && words[3] === 'AS' && words[4] === 'TRANSACTION'
  );
}

function hashEvent(event: TenantEvent): string {
  return createHash('sha256').update(canonicalJson(event)).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).sort(([left],[right]) => left.localeCompare(right))
      .map(([key,item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
