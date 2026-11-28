import {
  tenantApiOperationById,
  tenantApiParameterSchema,
  tenantApiRequestBodySchema,
  tenantApiResponseSchema,
  type TenantApiOperationId,
  type TenantApiRequest,
  type TenantApiOutput,
} from './api-operation.js';

export interface TenantApiTransportRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** HTTP-ready JSON text; transports can pass this directly to fetch/XHR clients. */
  readonly body?: string;
}

export interface TenantApiTransportResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface TenantApiTransport {
  send(request: TenantApiTransportRequest): Promise<TenantApiTransportResponse>;
}

export class TenantApiClientError extends Error {
  constructor(readonly status: number, readonly code: string, readonly requestId?: string, cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause });
    this.name = 'TenantApiClientError';
  }
}

function stringValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new TenantApiClientError(422, 'INVALID_INPUT');
}

function queryString(values: Readonly<Record<string, unknown>>): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) search.append(name, stringValue(item));
    else search.set(name, stringValue(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

/** A transport-injected SDK; authentication and network policy remain with the host application. */
export class TenantApiClient {
  constructor(private readonly transport: TenantApiTransport, private readonly basePath = '') {}

  async request<Id extends TenantApiOperationId>(request: TenantApiRequest<Id>): Promise<TenantApiOutput<Id>> {
    const operation = tenantApiOperationById.get(request.operationId);
    if (!operation) throw new TenantApiClientError(500, 'UNKNOWN_OPERATION');
    const path = request.path ?? {};
    const query = request.query ?? {};
    const headers = request.headers ?? {};
    const pathResult = tenantApiParameterSchema(operation, 'path').schema.safeParse(path);
    const queryResult = tenantApiParameterSchema(operation, 'query').schema.safeParse(query);
    const headerResult = tenantApiParameterSchema(operation, 'header').schema.safeParse(headers);
    if (!pathResult.success || !queryResult.success || !headerResult.success) throw new TenantApiClientError(422, 'INVALID_INPUT');
    const bodySchema = tenantApiRequestBodySchema(operation);
    let body: unknown;
    if (bodySchema) {
      const parsed = bodySchema.safeParse('body' in request ? request.body : undefined);
      if (!parsed.success) throw new TenantApiClientError(422, 'INVALID_INPUT');
      body = parsed.data;
    } else if ('body' in request) throw new TenantApiClientError(422, 'INVALID_INPUT');
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const record = body as Record<string, unknown>;
      for (const [name, value] of Object.entries(pathResult.data)) {
        const aliases = name === 'recordId' ? ['recordId', 'id'] : name === 'tenantId' ? ['tenantId', 'confirmTenantId'] : [name];
        for (const alias of aliases) if (Object.hasOwn(record, alias) && record[alias] !== value) throw new TenantApiClientError(422, 'INVALID_INPUT');
      }
    }

    let pathValue = operation.path;
    for (const [name, value] of Object.entries(pathResult.data)) {
      pathValue = pathValue.replace(`{${name}}`, encodeURIComponent(stringValue(value)));
    }
    if (/\{[^}]+\}/.test(pathValue)) throw new TenantApiClientError(422, 'INVALID_INPUT');
    const requestHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(headerResult.data)) requestHeaders[name] = stringValue(value);
    if (bodySchema) requestHeaders['content-type'] = 'application/json';
    let response: TenantApiTransportResponse;
    try {
      response = await this.transport.send({
        method: operation.method,
        url: `${this.basePath.replace(/\/$/, '')}${pathValue}${queryString(queryResult.data as Record<string, unknown>)}`,
        headers: requestHeaders,
        ...(bodySchema ? { body: JSON.stringify(body) } : {}),
      });
    } catch (cause) {
      // Keep the host transport failure inspectable without copying its text into the public message.
      throw new TenantApiClientError(0, 'TRANSPORT_ERROR', undefined, cause);
    }
    if (response.status < 200 || response.status >= 300) {
      const errorSchema = tenantApiResponseSchema(operation, response.status);
      const parsedError = errorSchema?.safeParse(response.body);
      const value = parsedError?.success && typeof parsedError.data === 'object' && parsedError.data !== null
        ? parsedError.data as { code?: unknown; requestId?: unknown } : undefined;
      throw new TenantApiClientError(response.status, typeof value?.code === 'string' ? value.code : 'HTTP_ERROR', typeof value?.requestId === 'string' ? value.requestId : undefined);
    }
    const schema = tenantApiResponseSchema(operation, response.status);
    if (!schema) {
      const error = response.body as { code?: unknown; requestId?: unknown } | null;
      throw new TenantApiClientError(response.status, typeof error?.code === 'string' ? error.code : 'HTTP_ERROR', typeof error?.requestId === 'string' ? error.requestId : undefined);
    }
    const parsedResponse = schema.safeParse(response.body);
    if (!parsedResponse.success) throw new TenantApiClientError(502, 'INVALID_RESPONSE');
    return parsedResponse.data as TenantApiOutput<Id>;
  }
}
