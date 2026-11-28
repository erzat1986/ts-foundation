import type { TenantApiHandlers } from '@ts-foundation/tenant-nestjs';
import { TenantError } from '@ts-foundation/tenant-core';

export interface ExampleHandlerCapabilities {
  readonly purge: boolean;
  readonly isolationMigration: boolean;
}

/** 不具备真实外部能力时，保留只读路由但拒绝会创建持久工作流的写入口。 */
export function gateExampleHandlers(handlers: TenantApiHandlers, capabilities: ExampleHandlerCapabilities): TenantApiHandlers {
  const unsupported = async (): Promise<never> => { throw new TenantError('CONFLICT'); };
  return Object.freeze({
    ...handlers,
    ...(capabilities.purge ? {} : {
      post_api_v1_tenants_tenantId_purge_previews: unsupported,
      post_api_v1_tenants_tenantId_purge_jobs: unsupported,
    }),
    ...(capabilities.isolationMigration ? {} : {
      post_api_v1_tenants_tenantId_isolation_migrations: unsupported,
    }),
  }) as TenantApiHandlers;
}
