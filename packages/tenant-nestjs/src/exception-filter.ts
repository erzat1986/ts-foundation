import { Catch, Inject, Injectable } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { normalizeTenantApiError } from '@ts-foundation/tenant-contracts';
import { TENANT_NEST_REQUEST_ID } from './tokens.js';
import type { TenantNestRequest } from './types.js';

@Catch()
@Injectable()
export class TenantApiExceptionFilter implements ExceptionFilter {
  constructor(@Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<TenantNestRequest>();
    const response = http.getResponse<unknown>();
    const result = normalizeTenantApiError(exception, request[TENANT_NEST_REQUEST_ID] ?? 'unknown');
    for (const [name, value] of Object.entries(result.headers)) this.adapterHost.httpAdapter.setHeader(response, name, value);
    this.adapterHost.httpAdapter.reply(response, result.body, result.status);
  }
}
