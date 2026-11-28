import { tenantApiOperations } from '@ts-foundation/tenant-contracts';
import type { TenantApiHandlers } from '@ts-foundation/tenant-nestjs';
import {
  createPlatformRegistryApiHandlers, createTenantAccessGrantApiHandlers, createTenantAdministratorApiHandlers,
  createTenantAuditApiHandlers, createTenantConfigApiHandlers, createTenantCreateApiHandlers,
  createTenantIsolationMigrationApiHandlers, createTenantJobApiHandlers, createTenantLifecycleApiHandlers,
  createTenantMembershipApiHandlers, createTenantModuleRouteApiHandlers, createTenantRegistryApiHandlers,
  createTenantThirdMappingApiHandlers, createTenantMoveExecutionApiHandlers, createTenantMovePreviewApiHandlers,
} from '@ts-foundation/tenant-postgres';
import type {
  PgAccessGrantAdministrationService, PgAccessGrantIssuanceService, PgAdministratorService, PgConfigNodeService,
  PgDatasourceBindingService, PgIsolationMigrationService, PgMembershipService, PgRegistryService,
  PgTenantAuditQueryService, PgTenantCreateProvisioningService, PgTenantJobQueryService,
  PgTenantLifecycleService, PgTenantMoveApiService, PgTenantRegistryService, PgThirdMappingService,
} from '@ts-foundation/tenant-postgres';

export interface ExampleHandlerServices {
  readonly tenantCreate: PgTenantCreateProvisioningService;
  readonly tenantRegistry: PgTenantRegistryService;
  readonly tenantLifecycle: PgTenantLifecycleService;
  readonly tenantAudit: PgTenantAuditQueryService;
  readonly tenantJobs: PgTenantJobQueryService;
  readonly isolationMigration: PgIsolationMigrationService;
  readonly config: PgConfigNodeService;
  readonly platformRegistry: PgRegistryService;
  readonly moduleRoutes: PgDatasourceBindingService;
  readonly administrators: PgAdministratorService;
  readonly thirdMappings: PgThirdMappingService;
  readonly memberships: PgMembershipService;
  readonly accessGrantIssuance: PgAccessGrantIssuanceService;
  readonly accessGrantAdministration: PgAccessGrantAdministrationService;
  readonly moves: PgTenantMoveApiService;
}

/** 只通过公开 PG handler factory 组合每个已发布 operation。 */
export function createExampleHandlers(services: ExampleHandlerServices): TenantApiHandlers {
  const handlers = {
    ...createTenantCreateApiHandlers(services.tenantCreate),
    ...createTenantRegistryApiHandlers(services.tenantRegistry),
    ...createTenantLifecycleApiHandlers(services.tenantLifecycle),
    ...createTenantAuditApiHandlers(services.tenantAudit),
    ...createTenantJobApiHandlers(services.tenantJobs),
    ...createTenantIsolationMigrationApiHandlers(services.isolationMigration),
    ...createTenantConfigApiHandlers(services.config),
    ...createPlatformRegistryApiHandlers(services.platformRegistry),
    ...createTenantModuleRouteApiHandlers(services.moduleRoutes),
    ...createTenantAdministratorApiHandlers(services.administrators),
    ...createTenantThirdMappingApiHandlers(services.thirdMappings),
    ...createTenantMembershipApiHandlers(services.memberships),
    ...createTenantAccessGrantApiHandlers(services.accessGrantIssuance, services.accessGrantAdministration),
    ...createTenantMovePreviewApiHandlers(services.moves),
    ...createTenantMoveExecutionApiHandlers(services.moves),
  } satisfies TenantApiHandlers;
  assertCompleteExampleHandlerMap(handlers);
  return handlers;
}

export function assertCompleteExampleHandlerMap(handlers: object): asserts handlers is TenantApiHandlers {
  const entries = Object.entries(handlers);
  const expected = new Set(tenantApiOperations.map(operation => operation.operationId));
  const actual = new Set(entries.map(([operationId]) => operationId));
  const missing = [...expected].filter(id => !actual.has(id));
  const unexpected = [...actual].filter(id => !expected.has(id));
  const invalid = entries.filter(([, handler]) => typeof handler !== 'function');
  if (missing.length || unexpected.length || invalid.length || actual.size !== tenantApiOperations.length) {
    throw new Error(`EXAMPLE_HANDLER_MAP_INVALID missing=${missing.join(',')} unexpected=${unexpected.join(',')} invalid=${invalid.map(([key]) => key).join(',')}`);
  }
}
