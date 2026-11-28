import { All, Controller, Inject, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { dispatchTenantApi } from '@ts-foundation/tenant-contracts';
import { TENANT_NEST_ACTOR, TENANT_NEST_OPTIONS, TENANT_NEST_REQUEST_ID } from './tokens.js';
import { TenantApiIdentityGuard, TenantNestIdentityError } from './identity-guard.js';
import { TenantApiExceptionFilter } from './exception-filter.js';
import { normalizeNestHeaders } from './header-normalization.js';
import type { TenantNestRequest, TenantNestRuntimeOptions } from './types.js';

@Controller()
@UseGuards(TenantApiIdentityGuard)
@UseFilters(TenantApiExceptionFilter)
export class TenantApiController {
  constructor(
    @Inject(TENANT_NEST_OPTIONS) private readonly options: TenantNestRuntimeOptions,
    @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
  ) {}

  // Nest documents a terminal wildcard as compatible with both Express and Fastify.
  @All('api/v1/*')
  async handle(@Req() request: TenantNestRequest, @Res() response: unknown): Promise<void> {
    const actor = request[TENANT_NEST_ACTOR];
    if (!actor) throw new TenantNestIdentityError('UNTRUSTED_CONTEXT');
    const headers = normalizeNestHeaders(request.headers, request.rawHeaders);
    const result = await dispatchTenantApi({
      method: request.method,
      url: request.originalUrl ?? request.url ?? '',
      headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      actor,
      requestId: request[TENANT_NEST_REQUEST_ID] ?? 'unknown',
    }, this.options.execute);
    const adapter = this.adapterHost.httpAdapter;
    for (const [name, value] of Object.entries(result.headers)) adapter.setHeader(response, name, value);
    adapter.reply(response, result.body, result.status);
  }
}
