import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { dispatchTenantApi, normalizeTenantApiError, tenantApiOperations } from '@ts-foundation/tenant-contracts';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { TenantFastifyExecutor, TenantFastifyHandlers, TenantFastifyOptions } from './types.js';

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

class TenantFastifyInvalidHeadersError extends Error {
  readonly code = 'INVALID_INPUT';
  constructor() {
    super('Repeated or malformed request header');
    this.name = 'TenantFastifyInvalidHeadersError';
  }
}

/** 将框架无关租户API dispatcher挂接到Fastify，授权仍由Core固定用例完成。 */
export const tenantFastifyPlugin: FastifyPluginAsync<TenantFastifyOptions> = async (fastify, options) => {
  if (!options || typeof options.identityVerifier?.verify !== 'function' || !options.handlers || typeof options.handlers !== 'object') {
    throw new TypeError('tenant-fastify requires a host identity verifier and complete API handler map');
  }
  const execute = createTenantFastifyExecutor(options.handlers);

  fastify.route({
    method: [...methods],
    url: '/api/v1/*',
    async handler(request, reply) {
      const requestId = getRequestId(request);
      try {
        const actor = await options.identityVerifier.verify({
          method: request.method,
          url: request.raw.url ?? request.url,
          headers: singleValueHeaders(request.headers, request.raw.rawHeaders),
          ...(request.body === undefined ? {} : { body: request.body }),
        });
        assertTrustedContext(actor);
        const result = await dispatchTenantApi({
          method: request.method,
          url: request.raw.url ?? request.url,
          headers: singleValueHeaders(request.headers, request.raw.rawHeaders),
          ...(request.body === undefined ? {} : { body: request.body }),
          actor,
          requestId,
        }, execute);
        for (const [name, value] of Object.entries(result.headers)) reply.header(name, value);
        return reply.code(result.status).send(result.body);
      } catch (error) {
        const result = normalizeTenantApiError(error, requestId);
        for (const [name, value] of Object.entries(result.headers)) reply.header(name, value);
        return reply.code(result.status).send(result.body);
      }
    },
  });
};

export function createTenantFastifyExecutor(handlers: TenantFastifyOptions['handlers']): TenantFastifyExecutor {
  for (const operation of tenantApiOperations) {
    if (typeof handlers?.[operation.operationId as keyof TenantFastifyHandlers] !== 'function') {
      throw new TypeError(`Missing API handler: ${operation.operationId}`);
    }
  }
  const execute: TenantFastifyExecutor = invocation => handlers[invocation.operationId](invocation as never);
  return execute;
}

function getRequestId(request: FastifyRequest): string {
  const supplied = request.headers['x-request-id'];
  return typeof supplied === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied) ? supplied : randomUUID();
}

function singleValueHeaders(headers: FastifyRequest['headers'], rawHeaders: readonly string[]): Record<string, string | undefined> {
  const counts = new Map<string, number>();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!.toLowerCase();
    const count = (counts.get(name) ?? 0) + 1;
    if (count > 1 && name !== 'cookie') throw new TenantFastifyInvalidHeadersError();
    counts.set(name, count);
  }
  const normalized: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || typeof value === 'string') {
      normalized[name] = value;
      continue;
    }
    if (name === 'cookie' && Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string')) {
      normalized[name] = value.join('; ');
      continue;
    }
    if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string') {
      throw new TenantFastifyInvalidHeadersError();
    }
    normalized[name] = value[0];
  }
  return normalized;
}

\n