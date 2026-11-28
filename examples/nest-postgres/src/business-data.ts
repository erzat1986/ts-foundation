import { TenantError, type BusinessScope, type ResolvedRoute, type TenantContext } from '@ts-foundation/tenant-core';
import { PgScopedDataService } from '@ts-foundation/tenant-postgres';
import type { Pool } from 'pg';
import type { TenantHostIdentityVerifier, TenantNestRequest } from '@ts-foundation/tenant-nestjs';
import { EXAMPLE_FILES_RESOURCE, EXAMPLE_MODULE_ID, EXAMPLE_ORDERS_RESOURCE, EXAMPLE_ROUTE_ALIAS } from './example-contract.js';

const ORDERS_SCOPE = (tenantId: string): BusinessScope => ({ targetTenantId: tenantId, resource: EXAMPLE_ORDERS_RESOURCE, action: 'read' });
const FILES_SCOPE = (tenantId: string): BusinessScope => ({ targetTenantId: tenantId, resource: EXAMPLE_FILES_RESOURCE, action: 'read' });
const MAX_BATCH_IDS = 100;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

export interface ExamplePageRequest {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ExamplePage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface ExampleOrder {
  readonly id: string;
  readonly payload: unknown;
}

/** 示例只公开文件元数据；底层存储键与二进制内容都不进入业务 API。 */
export interface ExampleFileMetadata {
  readonly id: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly byteSize: number;
}

export class ExampleBusinessDataService {
  private readonly scoped: PgScopedDataService;

  constructor(controlPool: Pool, createPool: (route: ResolvedRoute) => Pool) {
    this.scoped = new PgScopedDataService(controlPool, { createPool });
  }

  readOrder(actor: TenantContext, id: string): Promise<ExampleOrder | null> {
    return this.scoped.runScopedTransaction(actor, ORDERS_SCOPE(requireSelectedTenant(actor)), 'READ',
      { moduleId: EXAMPLE_MODULE_ID, alias: EXAMPLE_ROUTE_ALIAS }, async query => {
        const result = await query<{ id: string; payload: unknown }>(
          'SELECT id,payload FROM foundation_data.example_order WHERE id=$1', [id],
        );
        return result.rows[0] ?? null;
      });
  }

  listOrders(actor: TenantContext, request?: ExamplePageRequest): Promise<ExamplePage<ExampleOrder>> {
    const page = normalizePageRequest(request);
    return this.scoped.runScopedTransaction(actor, ORDERS_SCOPE(requireSelectedTenant(actor)), 'READ',
      { moduleId: EXAMPLE_MODULE_ID, alias: EXAMPLE_ROUTE_ALIAS }, async query => {
        const result = await query<{ id: string; payload: unknown }>(
          `SELECT id,payload FROM foundation_data.example_order
           WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2`, [page.cursor, page.limit + 1],
        );
        const items = result.rows.slice(0, page.limit);
        return { items, nextCursor: result.rows.length > page.limit ? items.at(-1)!.id : null };
      });
  }

  readOrders(actor: TenantContext, ids: readonly string[]): Promise<ExampleOrder[]> {
    const boundedIds = normalizeBatchIds(ids);
    return this.scoped.runScopedTransaction(actor, ORDERS_SCOPE(requireSelectedTenant(actor)), 'READ',
      { moduleId: EXAMPLE_MODULE_ID, alias: EXAMPLE_ROUTE_ALIAS }, async query => {
        const result = await query<{ id: string; payload: unknown }>(
          'SELECT id,payload FROM foundation_data.example_order WHERE id=ANY($1::text[]) ORDER BY id', [boundedIds],
        );
        return result.rows;
      });
  }

  exportOrders(actor: TenantContext, request?: ExamplePageRequest): Promise<ExamplePage<ExampleOrder>> {
    return this.listOrders(actor, request);
  }

  readFileMetadata(actor: TenantContext, id: string): Promise<ExampleFileMetadata | null> {
    return this.scoped.runScopedTransaction(actor, FILES_SCOPE(requireSelectedTenant(actor)), 'READ',
      { moduleId: EXAMPLE_MODULE_ID, alias: EXAMPLE_ROUTE_ALIAS }, async query => {
        const result = await query<{ id: string; fileName: string; mediaType: string; byteSize: string | number }>(
          `SELECT id,file_name AS "fileName",media_type AS "mediaType",byte_size AS "byteSize"
           FROM foundation_data.example_file WHERE id=$1`, [id],
        );
        return result.rows[0] ? mapFileMetadata(result.rows[0]) : null;
      });
  }

  listFileMetadata(actor: TenantContext, request?: ExamplePageRequest): Promise<ExamplePage<ExampleFileMetadata>> {
    const page = normalizePageRequest(request);
    return this.scoped.runScopedTransaction(actor, FILES_SCOPE(requireSelectedTenant(actor)), 'READ',
      { moduleId: EXAMPLE_MODULE_ID, alias: EXAMPLE_ROUTE_ALIAS }, async query => {
        const result = await query<{ id: string; fileName: string; mediaType: string; byteSize: string | number }>(
          `SELECT id,file_name AS "fileName",media_type AS "mediaType",byte_size AS "byteSize"
           FROM foundation_data.example_file WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2`,
          [page.cursor, page.limit + 1],
        );
        const items = result.rows.slice(0, page.limit).map(mapFileMetadata);
        return { items, nextCursor: result.rows.length > page.limit ? items.at(-1)!.id : null };
      });
  }

  exportFileMetadata(actor: TenantContext, request?: ExamplePageRequest): Promise<ExamplePage<ExampleFileMetadata>> {
    return this.listFileMetadata(actor, request);
  }

  close(): Promise<void> { return this.scoped.close(); }
}

function normalizeBatchIds(ids: readonly string[]): string[] {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BATCH_IDS
    || ids.some(id => typeof id !== 'string' || id.length < 1 || id.length > 128)) {
    throw new TenantError('INVALID_INPUT');
  }
  return [...new Set(ids)];
}

function requireSelectedTenant(actor: TenantContext): string {
  if (actor.selectedTenantId === null) throw new TenantError('INVALID_INPUT');
  return actor.selectedTenantId;
}

function mapFileMetadata(row: { id: string; fileName: string; mediaType: string; byteSize: string | number }): ExampleFileMetadata {
  const byteSize = Number(row.byteSize);
  if (!Number.isSafeInteger(byteSize) || byteSize < 0) throw new Error('EXAMPLE_FILE_SIZE_INVALID');
  return { id: row.id, fileName: row.fileName, mediaType: row.mediaType, byteSize };
}

/** 后台任务每次运行都从凭据和租户选择重新取得可信上下文。 */
export async function runExampleJob(
  identity: TenantHostIdentityVerifier,
  data: ExampleBusinessDataService,
  credential: string,
  tenantId: string,
  page?: ExamplePageRequest,
): Promise<ExamplePage<ExampleOrder>> {
  const request: TenantNestRequest = {
    method: 'GET', headers: { authorization: `Bearer ${credential}`, 'x-tenant-id': tenantId },
  };
  const actor = await identity.verify(request);
  return data.exportOrders(actor, page);
}

/** 把HTTP query字符串转为受限分页参数；重复、非法及超范围输入一律拒绝。 */
export function parseExamplePageRequest(limit: unknown, cursor: unknown): ExamplePageRequest {
  let parsedLimit: number | undefined;
  if (limit !== undefined) {
    if (typeof limit !== 'string' || !/^[1-9]\d*$/.test(limit)) throw new TenantError('INVALID_INPUT');
    parsedLimit = Number(limit);
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 128)) {
    throw new TenantError('INVALID_INPUT');
  }
  const parsed = normalizePageRequest({ ...(parsedLimit === undefined ? {} : { limit: parsedLimit }),
    ...(cursor === undefined ? {} : { cursor }) });
  return { limit: parsed.limit, ...(parsed.cursor === null ? {} : { cursor: parsed.cursor }) };
}

function normalizePageRequest(request?: ExamplePageRequest): { limit: number; cursor: string | null } {
  if (request === undefined) return { limit: DEFAULT_PAGE_SIZE, cursor: null };
  if (typeof request !== 'object' || request === null || Array.isArray(request)
    || (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > MAX_PAGE_SIZE))
    || (request.cursor !== undefined && (typeof request.cursor !== 'string' || request.cursor.length < 1 || request.cursor.length > 128))) {
    throw new TenantError('INVALID_INPUT');
  }
  return { limit: request.limit ?? DEFAULT_PAGE_SIZE, cursor: request.cursor ?? null };
}
