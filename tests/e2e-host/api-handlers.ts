import { tenantApiOperations } from '@ts-foundation/tenant-contracts';
import type { TenantApiHandlers } from '@ts-foundation/tenant-nestjs';
import {
  createPlatformRegistryApiHandlers,
  createTenantAccessGrantApiHandlers,
  createTenantAdministratorApiHandlers,
  createTenantAuditApiHandlers,
  createTenantConfigApiHandlers,
  createTenantCreateApiHandlers,
  createTenantIsolationMigrationApiHandlers,
  createTenantJobApiHandlers,
  createTenantLifecycleApiHandlers,
  createTenantMembershipApiHandlers,
  createTenantModuleRouteApiHandlers,
  createTenantRegistryApiHandlers,
  createTenantThirdMappingApiHandlers,
} from '@ts-foundation/tenant-postgres';
import type {
  PgAccessGrantAdministrationService,
  PgAccessGrantIssuanceService,
  PgAdministratorService,
  PgConfigNodeService,
  PgDatasourceBindingService,
  PgIsolationMigrationService,
  PgMembershipService,
  PgRegistryService,
  PgTenantAuditQueryService,
  PgTenantCreateProvisioningService,
  PgTenantJobQueryService,
  PgTenantLifecycleService,
  PgTenantMoveApiService,
  PgTenantRegistryService,
  PgThirdMappingService,
} from '@ts-foundation/tenant-postgres';
import { createTenantMoveExecutionApiHandlers, createTenantMovePreviewApiHandlers } from '@ts-foundation/tenant-postgres';

export interface E2EHandlerServices {
  tenantCreate: PgTenantCreateProvisioningService;
  tenantRegistry: PgTenantRegistryService;
  tenantLifecycle: PgTenantLifecycleService;
  tenantAudit: PgTenantAuditQueryService;
  tenantJobs: PgTenantJobQueryService;
  isolationMigration: PgIsolationMigrationService;
  config: PgConfigNodeService;
  platformRegistry: PgRegistryService;
  moduleRoutes: PgDatasourceBindingService;
  administrators: PgAdministratorService;
  thirdMappings: PgThirdMappingService;
  memberships: PgMembershipService;
  accessGrantIssuance: PgAccessGrantIssuanceService;
  accessGrantAdministration: PgAccessGrantAdministrationService;
  moves: PgTenantMoveApiService;
}

/** Compose only the public PG handler factories; the compile-time map must cover every contract operation. */
export function createE2EHandlers(services: E2EHandlerServices): TenantApiHandlers {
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
  assertCompleteE2EHandlerMap(handlers);
  return handlers;
}

export function assertCompleteE2EHandlerMap(handlers: object): asserts handlers is TenantApiHandlers {
  const entries = Object.entries(handlers);
  const expected = new Set(tenantApiOperations.map(operation => operation.operationId));
  const actual = new Set(entries.map(([operationId]) => operationId));
  const missing = [...expected].filter(operationId => !actual.has(operationId));
  const unexpected = [...actual].filter(operationId => !expected.has(operationId));
  const invalid = entries.filter(([, handler]) => typeof handler !== 'function');
  if (missing.length || unexpected.length || invalid.length) {
    throw new Error(`E2E_HANDLER_MAP_INVALID missing=${missing.join(',')} unexpected=${unexpected.join(',')} invalid=${invalid.map(([key]) => key).join(',')}`);
  }
}
