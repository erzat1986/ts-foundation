import type {
  TenantApiClient} from '@ts-foundation/tenant-contracts';
import {
  tenantApiOperationById,
  tenantApiOperations,
  type TenantApiOperation,
  type TenantApiOperationId,
  type TenantApiRequest,
  type TenantApiTransport,
} from '@ts-foundation/tenant-contracts';

export interface ApiRequestOptions {
  readonly path?: Readonly<Record<string, unknown>>;
  readonly query?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
}

/** 仅从canonical OpenAPI operation表选择接口，避免UI再维护一份URL/DTO清单。 */
export function findOperation(method: string, path: string): TenantApiOperation {
  const operation = tenantApiOperations.find(item => item.method === method.toUpperCase() && item.path === path);
  if (!operation || !tenantApiOperationById.has(operation.operationId)) throw new Error('API_OPERATION_NOT_FOUND');
  return operation;
}

/** 入口保留SDK的运行时schema校验；认证与网络策略仍由宿主transport负责。 */
export function invokeApi(
  client: TenantApiClient,
  method: string,
  path: string,
  options: ApiRequestOptions = {},
): Promise<unknown> {
  const operation = findOperation(method, path);
  const request = {
    operationId: operation.operationId as TenantApiOperationId,
    ...(options.path ? { path: options.path } : {}),
    ...(options.query ? { query: options.query } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    ...('body' in options ? { body: options.body } : {}),
  } as TenantApiRequest;
  return client.request(request);
}

export function requestSchema(operation: TenantApiOperation): Record<string, unknown> | undefined {
  return operation.requestBody?.content?.['application/json']?.schema;
}

/** Same-origin transport for hosts using HttpOnly session cookies; it stores no auth data. */
export function createSameOriginTenantTransport(): TenantApiTransport {
  return {
    async send(request) {
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        credentials: 'same-origin',
        ...(request.body === undefined ? {} : { body: request.body }),
      });
      let body: unknown = null;
      if (response.status !== 204) {
        try { body = await response.json() as unknown; }
        catch { body = { code: 'INVALID_RESPONSE' }; }
      }
      return { status: response.status, headers: Object.fromEntries(response.headers.entries()), body };
    },
  };
}

export function safeRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function safeRows(value: unknown): readonly Record<string, unknown>[] {
  const rows = safeRecord(value).items;
  return Array.isArray(rows) ? rows.map(safeRecord) : [];
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

export function safeDisplayValue(value: unknown): string {
  if (value === null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(safeDisplayValue).join('、');
  return '[结构化数据]';
}

export function safeFields(row: Readonly<Record<string, unknown>>): readonly (readonly [string, unknown])[] {
  const hidden = /secretref|password|token|credential|connectionstring|hash/i;
  return Object.entries(row).filter(([key]) => !hidden.test(key));
}
