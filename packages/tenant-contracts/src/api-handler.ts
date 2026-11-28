import {
  tenantApiOperations,
  tenantApiParameterSchema,
  tenantApiRequestBodySchema,
  tenantApiResponseSchema,
  type TenantApiExecutor,
  type TenantApiInvocation,
  type TenantApiOperation,
} from './api-operation.js';

export interface TenantApiHttpRequest<Actor = unknown> {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
  /** Supplied by the HTTP host after authentication; this package does not create identity. */
  readonly actor?: Actor;
  readonly requestId: string;
}

export interface TenantApiHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

interface ParsedRequest {
  readonly path: Readonly<Record<string, unknown>>;
  readonly query: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
}

const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const errorStatus: Readonly<Record<string, number>> = {
  UNAUTHENTICATED: 401,
  UNTRUSTED_CONTEXT: 401,
  MISSING_CONTEXT: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INVALID_INPUT: 422,
  VERSION_CONFLICT: 409,
  RATE_LIMITED: 429,
  IDEMPOTENCY_CONFLICT: 409,
  CONFLICT: 409,
  RETRYABLE_CONFLICT: 409,
  SECURITY_PENDING: 409,
  UNKNOWN_EFFECT: 409,
  TENANT_FROZEN: 409,
  LEASE_LOST: 409,
  INVALID_LEASE: 409,
  ROUTE_NOT_CONFIGURED: 409,
  INVALID_PARENT_STATE: 409,
  INVALID_TREE: 409,
  ALREADY_INITIALIZED: 409,
  LAST_PLATFORM_OWNER: 409,
  TRANSACTION_CLOSED: 409,
  MAX_DEPTH: 409,
  MOVE_LIMIT_EXCEEDED: 409,
  TREE_LIMIT_EXCEEDED: 409,
  DATA_CONNECTION_TIMEOUT: 503,
};

function failure(status: number, requestId: string, code: string, message: string, retryable = status === 429 || status === 503): TenantApiHttpResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: { code, message, requestId, retryable } };
}

function routeMatch(operation: TenantApiOperation, pathname: string): Record<string, string> | undefined {
  const names: string[] = [];
  const pattern = operation.path.split('/').map(segment => {
    const match = /^\{([^{}]+)\}$/.exec(segment);
    if (!match) return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    names.push(match[1]!);
    return '([^/]+)';
  }).join('/');
  const matched = new RegExp(`^${pattern}$`).exec(pathname);
  if (!matched) return undefined;
  try {
    const values = names.map((name, index) => [name, decodeURIComponent(matched[index + 1]!)] as const);
    if (values.some(([, value]) => value.includes('/') || value.includes('\\') || value.includes('\0'))) return undefined;
    return Object.fromEntries(values);
  } catch {
    return undefined;
  }
}

function collectQuery(url: URL): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  url.searchParams.forEach((value, name) => {
    if (Object.hasOwn(result, name)) throw new TypeError('Duplicate query parameter');
    result[name] = value;
  });
  return result;
}

function collectHeaders(operation: TenantApiOperation, headers: Readonly<Record<string, string | undefined>>): Record<string, unknown> {
  const supplied = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(headers)) {
    const normalized = key.toLowerCase();
    if (supplied.has(normalized)) throw new TypeError('Duplicate case-insensitive header');
    supplied.set(normalized, value);
  }
  const result: Record<string, unknown> = {};
  for (const parameter of (operation.parameters ?? []).filter(item => item.in === 'header')) {
    const value = supplied.get(parameter.name.toLowerCase());
    if (value !== undefined) result[parameter.name] = value;
  }
  return result;
}

function hasJsonContentType(headers: Readonly<Record<string, string | undefined>>): boolean {
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type');
  return typeof entry?.[1] === 'string' && entry[1].split(';', 1)[0]!.trim().toLowerCase() === 'application/json';
}

function samePathBodyIds(path: Record<string, unknown>, body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return true;
  const value = body as Record<string, unknown>;
  for (const [name, pathValue] of Object.entries(path)) {
    const aliases = name === 'recordId' ? ['recordId', 'id'] : name === 'tenantId' ? ['tenantId', 'confirmTenantId'] : [name];
    for (const alias of aliases) {
      if (Object.hasOwn(value, alias) && value[alias] !== pathValue) return false;
    }
  }
  return true;
}

function parseRequest(operation: TenantApiOperation, url: URL, request: Pick<TenantApiHttpRequest, 'headers' | 'body'>): ParsedRequest | undefined {
  const path = routeMatch(operation, url.pathname);
  if (!path) return undefined;
  const query = collectQuery(url);
  const headers = collectHeaders(operation, request.headers);
  const pathResult = tenantApiParameterSchema(operation, 'path').schema.safeParse(path);
  const queryResult = tenantApiParameterSchema(operation, 'query').schema.safeParse(query);
  const headerResult = tenantApiParameterSchema(operation, 'header').schema.safeParse(headers);
  if (!pathResult.success || !queryResult.success || !headerResult.success) throw new TypeError('Invalid request parameter');
  if (request.body !== undefined && !samePathBodyIds(pathResult.data as Record<string, unknown>, request.body)) throw new TypeError('Path and body identifiers do not match');
  const bodySchema = tenantApiRequestBodySchema(operation);
  if (bodySchema) {
    if (request.body !== undefined && !hasJsonContentType(request.headers)) throw new TypeError('Unsupported request Content-Type');
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) throw new TypeError('Invalid request body');
    return { path: pathResult.data as Record<string, unknown>, query: queryResult.data as Record<string, unknown>, headers: headerResult.data as Record<string, unknown>, body: parsed.data };
  }
  if (request.body !== undefined) throw new TypeError('Unexpected request body');
  return { path: pathResult.data as Record<string, unknown>, query: queryResult.data as Record<string, unknown>, headers: headerResult.data as Record<string, unknown> };
}

/** 供HTTP框架适配器复用的安全错误映射，统一状态码、消息与重试标记。 */
export function normalizeTenantApiError(error: unknown, requestId: string): TenantApiHttpResponse {
  const suppliedCode = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  const known = suppliedCode !== undefined && Object.hasOwn(errorStatus, suppliedCode);
  const code = known ? suppliedCode! : 'SERVICE_UNAVAILABLE';
  const status = known ? errorStatus[code]! : 503;
  const message = status === 503 ? '服务暂不可用' : status === 429 ? '请求过于频繁' : status === 401 ? '需要有效身份' : status === 403 ? '无权执行此操作' : status === 404 ? '资源不存在' : status === 422 ? '请求格式无效' : '请求与当前资源状态冲突';
  return failure(status, requestId, known ? code : 'SERVICE_UNAVAILABLE', message,
    known && (status === 429 || status === 503 || code === 'RETRYABLE_CONFLICT'));
}

/** Framework-neutral dispatcher: authentication and authorization remain host/Core responsibilities. */
export async function dispatchTenantApi<Actor>(request: TenantApiHttpRequest<Actor>, execute: TenantApiExecutor<Actor>): Promise<TenantApiHttpResponse> {
  if (typeof request.method !== 'string' || !methods.has(request.method.toUpperCase()) || typeof request.requestId !== 'string' || !request.requestId || request.requestId.length > 200 || typeof request.url !== 'string') return failure(422, typeof request.requestId === 'string' && request.requestId ? request.requestId : 'unknown', 'INVALID_INPUT', '请求格式无效');
  if (request.actor === undefined || request.actor === null) return failure(401, request.requestId, 'UNAUTHENTICATED', '需要有效身份');
  let url: URL;
  try {
    url = new URL(request.url, 'http://tenant-api.invalid');
    if (!request.url.startsWith('/') || request.url.startsWith('//') || url.origin !== 'http://tenant-api.invalid') {
      return failure(422, request.requestId, 'INVALID_INPUT', '请求格式无效');
    }
  }
  catch { return failure(422, request.requestId, 'INVALID_INPUT', '请求格式无效'); }
  const method = request.method.toUpperCase();
  const operation = tenantApiOperations.find(candidate => candidate.method === method && routeMatch(candidate, url.pathname) !== undefined);
  if (!operation) return failure(404, request.requestId, 'NOT_FOUND', '资源不存在');
  let parsed: ParsedRequest | undefined;
  try { parsed = parseRequest(operation, url, request); }
  catch { return failure(422, request.requestId, 'INVALID_INPUT', '请求格式无效'); }
  if (!parsed) return failure(404, request.requestId, 'NOT_FOUND', '资源不存在');
  try {
    const invocation = { operationId: operation.operationId, actor: request.actor, requestId: request.requestId, ...parsed } as TenantApiInvocation<Actor>;
    const result = await execute(invocation);
    if (!Number.isInteger(result.status) || result.status < 200 || result.status > 299) return failure(503, request.requestId, 'INVALID_RESPONSE', '服务暂不可用');
    const schema = tenantApiResponseSchema(operation, result.status);
    if (!schema) return failure(503, request.requestId, 'INVALID_RESPONSE', '服务暂不可用');
    const response = schema.safeParse(result.body);
    if (!response.success) return failure(503, request.requestId, 'INVALID_RESPONSE', '服务暂不可用');
    return { status: result.status, headers: { ...result.headers, 'content-type': 'application/json' }, body: response.data };
  } catch (error) {
    return normalizeTenantApiError(error, request.requestId);
  }
}

\n