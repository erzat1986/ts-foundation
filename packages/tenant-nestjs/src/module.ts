import { Module } from '@nestjs/common';
import type { DynamicModule, Provider } from '@nestjs/common';
import type { TenantNestOptions, TenantNestRuntimeOptions } from './types.js';
import { TENANT_NEST_OPTIONS } from './tokens.js';
import { TenantApiController } from './controller.js';
import { TenantApiIdentityGuard } from './identity-guard.js';
import { TenantApiExceptionFilter } from './exception-filter.js';
import { createTenantApiExecutor } from './operation-handlers.js';
import { TenantNestBootstrapService } from './bootstrap.js';

@Module({
  controllers: [TenantApiController],
  providers: [TenantApiIdentityGuard, TenantApiExceptionFilter],
})
export class TenantNestModule {
  static register(options: TenantNestOptions): DynamicModule {
    if (!options || typeof options.identityVerifier?.verify !== 'function' || !options.handlers || typeof options.handlers !== 'object') {
      throw new TypeError('TenantNestModule requires a host identity verifier and complete API handler map');
    }
    if (options.bootstrap !== undefined && (!options.bootstrap
      || typeof options.bootstrap.identityVerifier?.verify !== 'function'
      || typeof options.bootstrap.service?.bootstrapOnce !== 'function')) {
      throw new TypeError('TenantNestModule bootstrap requires a host identity verifier and one-time bootstrap service');
    }
    const runtimeOptions: TenantNestRuntimeOptions = Object.freeze({ ...options, execute: createTenantApiExecutor(options.handlers) });
    const optionsProvider: Provider = { provide: TENANT_NEST_OPTIONS, useValue: runtimeOptions };
    const providers: Provider[] = [optionsProvider];
    const exports: Array<symbol | typeof TenantNestBootstrapService> = [TENANT_NEST_OPTIONS];
    if (options.bootstrap) {
      providers.push(TenantNestBootstrapService);
      exports.push(TenantNestBootstrapService);
    }
    return { module: TenantNestModule, providers, exports };
  }
}
