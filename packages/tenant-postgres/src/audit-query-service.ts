import { TenantError } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator, TenantContext } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { Pool, QueryResultRow } from 'pg';
import { PgManagementPolicy } from './management-policy.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const CURSOR_VERSION = 1;

export interface TenantAuditQuery {
  readonly tenantId: string;
  readonly action?: string;
  readonly eventType?: string;
  readonly from?: string;
  readonly to?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface TenantAuditEntry {
  readonly eventId: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly actorId: string;
  readonly action: string;
  readonly eventType: string;
  readonly occurredAt: string;
}

export interface TenantAuditPage {
  readonly items: readonly TenantAuditEntry[];
  readonly nextCursor: string | null;
}

interface AuditRow extends QueryResultRow {
  event_id: string; aggregate_id: string; aggregate_version: number | string;
  actor_id: string; action: string; event_type: string; occurred_at: Date | string;
}

interface Cursor { readonly version: 1; readonly occurredAt: string; readonly eventId: string; }

/** Fixed, read-only tenant-scoped audit projection with bounded keyset pagination. */
export class PgTenantAuditQueryService {
  private readonly authorization: PgManagementPolicy;

  constructor(private readonly pool: Pool, options: { readonly identityRevalidator?: IdentityRevalidator } = {}) {
    if (!pool || typeof pool.query !== 'function' || !options
      || options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function') throw new TenantError('INVALID_INPUT');
    this.authorization = new PgManagementPolicy(pool,options.identityRevalidator);
  }

  async list(actor: TenantContext, input: TenantAuditQuery): Promise<TenantAuditPage> {
    assertTrustedContext(actor);
    const query = validateQuery(input);
    await this.authorization.checkManagement(actor,query.tenantId,'tenant:audit:read');
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    const result = await this.pool.query<AuditRow>(`SELECT a.event_id,a.aggregate_id,a.aggregate_version,a.actor_id,a.action,COALESCE(o.type,a.action) AS event_type,a.occurred_at
      FROM foundation.audit_tenant_scope scope
      JOIN foundation.audit a ON a.event_id=scope.event_id
      LEFT JOIN foundation.outbox o ON o.event_id=a.event_id
      WHERE scope.tenant_id=$1
        AND ($2::text IS NULL OR a.action=$2)
        AND ($3::text IS NULL OR COALESCE(o.type,a.action)=$3)
        AND ($4::timestamptz IS NULL OR a.occurred_at >= $4)
        AND ($5::timestamptz IS NULL OR a.occurred_at < $5)
        AND ($6::timestamptz IS NULL OR (a.occurred_at,a.event_id)<($6,$7))
      ORDER BY a.occurred_at DESC,a.event_id DESC LIMIT $8`,
    [query.tenantId,
      query.action ?? null,query.eventType ?? null,query.from ?? null,query.to ?? null,cursor?.occurredAt ?? null,cursor?.eventId ?? null,query.limit+1]);
    const hasMore = result.rows.length > query.limit;
    const selected = result.rows.slice(0,query.limit).map(toEntry);
    const last = selected.at(-1);
    return Object.freeze({
      items:Object.freeze(selected),
      nextCursor:hasMore && last ? encodeCursor({ version:CURSOR_VERSION,occurredAt:last.occurredAt,eventId:last.eventId }) : null,
    });
  }
}

function validateQuery(input: TenantAuditQuery): TenantAuditQuery & { readonly limit: number } {
  if (!input || !isIdentifier(input.tenantId)) throw new TenantError('INVALID_INPUT');
  const limit = input.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new TenantError('INVALID_INPUT');
  if (input.action !== undefined && (typeof input.action !== 'string' || !/^[A-Za-z][A-Za-z0-9._:-]{0,159}$/.test(input.action))) throw new TenantError('INVALID_INPUT');
  if (input.eventType !== undefined && (typeof input.eventType !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,159}$/.test(input.eventType))) throw new TenantError('INVALID_INPUT');
  for (const value of [input.from,input.to]) {
    if (value !== undefined && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) throw new TenantError('INVALID_INPUT');
  }
  if (input.from && input.to && Date.parse(input.from) >= Date.parse(input.to)) throw new TenantError('INVALID_INPUT');
  if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 1_024)) throw new TenantError('INVALID_INPUT');
  return { ...input,limit };
}

function toEntry(row: AuditRow): TenantAuditEntry {
  const aggregateVersion = Number(row.aggregate_version);
  const time = row.occurred_at instanceof Date ? row.occurred_at.getTime() : Date.parse(row.occurred_at);
  if (!isIdentifier(row.event_id) || !isIdentifier(row.aggregate_id) || !isIdentifier(row.actor_id)
    || typeof row.action !== 'string' || !/^[A-Za-z][A-Za-z0-9._:-]{0,159}$/.test(row.action)
    || typeof row.event_type !== 'string' || !/^[A-Za-z][A-Za-z0-9._:-]{0,159}$/.test(row.event_type)
    || !Number.isSafeInteger(aggregateVersion) || aggregateVersion < 1 || !Number.isFinite(time)) throw new TenantError('CONFLICT');
  const occurredAt = new Date(time).toISOString();
  // request_id and outbox payload are intentionally excluded from this read model.
  return Object.freeze({ eventId:row.event_id,aggregateId:row.aggregate_id,aggregateVersion,
    actorId:row.actor_id,action:row.action,eventType:row.event_type,occurredAt });
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor),'utf8').toString('base64url');
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') throw new Error();
    const cursor = parsed as Partial<Cursor>;
    if (cursor.version !== CURSOR_VERSION || !isIdentifier(cursor.eventId) || typeof cursor.occurredAt !== 'string'
      || !Number.isFinite(Date.parse(cursor.occurredAt))) throw new Error();
    return { version:CURSOR_VERSION,eventId:cursor.eventId,occurredAt:new Date(cursor.occurredAt).toISOString() };
  } catch { throw new TenantError('INVALID_INPUT'); }
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
}
