import { Test } from '@nestjs/testing';
import type { Clock, IsolationMigrationProvider, TenantPurgeProviders } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { TenantError } from '@ts-foundation/tenant-core';
import {
  PgAccessGrantAdministrationService,
  PgAccessGrantIssuanceService,
  PgAdministratorService,
  PgConfigNodeService,
  PgDatasourceBindingService,
  PgIsolationMigrationService,
  PgManagementPolicy,
  PgMembershipService,
  PgRegistryService,
  PgTenantAuditQueryService,
  PgTenantCreateProvisioningService,
  PgTenantJobQueryService,
  PgTenantLifecycleService,
  PgTenantRegistryService,
  PgThirdMappingService,
  createPgTenantMoveApiService,
} from '@ts-foundation/tenant-postgres';
import { TenantApiExceptionFilter, TenantHostAuthenticationError, TenantNestModule } from '@ts-foundation/tenant-nestjs';
import type { TenantNestRequest } from '@ts-foundation/tenant-nestjs';
import { createE2EHandlers } from './api-handlers.js';
import type { E2EHandlerServices } from './api-handlers.js';
import { createE2EHostController, E2E_IDENTITY_RUNTIME } from './host-controller.js';
import { createE2EHostIdentity } from './identity-cookie.js';
import type { E2ESecretRefs } from './identity-cookie.js';

const clock: Clock = { now: () => new Date().toISOString() };

/** Creates a complete host using the same PostgreSQL facades used by application integrations. */
export function createE2EApplication(pool: Pool, identityInput: {
  readonly subjectId: string;
  readonly initialTenantId: string;
  readonly provisioningModuleId?: string;
  readonly secretRefs: E2ESecretRefs;
  readonly profiles?: Readonly<Record<string, { readonly subjectId: string; readonly initialTenantId: string }>>;
}) {
  const management = new PgManagementPolicy(pool);
  const registry = new PgTenantRegistryService(pool, { clock });
  const moves = createPgTenantMoveApiService(pool, {
    clock,
    grantExpansionApproval: {
      async assertGrantExpansionPreapproved(_actor, request) {
        if (request.added.length) throw new Error('E2E_GRANT_EXPANSION_REQUIRES_APPROVAL');
      },
    },
  });
  const grantAuthorityPolicy = {
    async grantAuthority(actor: Parameters<typeof management.checkManagement>[0], request: {
      readonly targetTenantId: string; readonly resource: string; readonly actions: readonly string[];
    }) {
      await management.checkManagement(actor, request.targetTenantId, 'grant:manage');
      return {
        allowedTargets: [request.targetTenantId], resourceActions: { [request.resource]: [...request.actions] },
        includeDescendants: false, maxExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString(), allowSelfGrant: false,
      };
    },
  };
  const services: E2EHandlerServices = {
    tenantCreate: new PgTenantCreateProvisioningService(pool, {
      clock,
      planFactory: () => ({ targetKind: 'CREATE_NEW', providerId: 'postgres', targetRef: 'local-test-only', migrationPolicyId: 'none',
        routes: [{ moduleId: identityInput.provisioningModuleId ?? 'e2e-module', alias: 'default', expectedBindingVersion: null }] }),
    }),
    tenantRegistry: registry,
    tenantLifecycle: new PgTenantLifecycleService(pool, {
      clock, retention: { async getRetentionMs() { return 0; } }, providers: createDisabledPurgeProviders(),
    }),
    tenantAudit: new PgTenantAuditQueryService(pool), tenantJobs: new PgTenantJobQueryService(pool),
    isolationMigration: new PgIsolationMigrationService(pool, {
      clock, leaseMs: 30_000, datasetCatalog: { listDatasetIds: () => [] }, provider: createDisabledMigrationProvider(),
      targetSourceResolver: { async resolveTargetSourceIds() { return {}; } },
    }),
    config: new PgConfigNodeService(pool, { authorization: management, clock }),
    platformRegistry: new PgRegistryService(pool, { clock }),
    moduleRoutes: new PgDatasourceBindingService(pool, { clock }),
    administrators: new PgAdministratorService(pool), thirdMappings: new PgThirdMappingService(pool, { clock }),
    memberships: new PgMembershipService(pool), accessGrantIssuance: new PgAccessGrantIssuanceService(pool, { grantAuthorityPolicy }),
    accessGrantAdministration: new PgAccessGrantAdministrationService(pool), moves,
  };
  const handlers = createE2EHandlers(services);
  return { handlers, services, identity: createE2EHostIdentity(pool, identityInput), close: async () => undefined };
}

export async function startE2ENestHost(pool: Pool, identityInput: {
  readonly subjectId: string; readonly initialTenantId: string; readonly secretRefs: E2ESecretRefs;
  readonly profiles?: Readonly<Record<string, { readonly subjectId: string; readonly initialTenantId: string }>>;
}) {
  const runtime = createE2EApplication(pool, identityInput);
  const hostController = createE2EHostController();
  const module = await Test.createTestingModule({
    imports: [TenantNestModule.register({
      identityVerifier: {
        async verify(request: TenantNestRequest) {
          try { return await runtime.identity.verify(request); }
          catch (error) {
            if (error instanceof TenantError && error.code === 'UNAUTHENTICATED' ||
              error instanceof Error && error.message === 'E2E_SESSION_UNAUTHENTICATED') {
              throw new TenantHostAuthenticationError();
            }
            throw error;
          }
        },
      },
      handlers: runtime.handlers,
    })],
    controllers: [hostController],
    providers: [{ provide: E2E_IDENTITY_RUNTIME, useValue: runtime.identity }, TenantApiExceptionFilter],
  }).compile();
  const app = module.createNestApplication();
  try {
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { address: string; port: number } | null;
    if (!address || address.address !== '127.0.0.1' || !address.port) throw new Error('E2E_NEST_LOOPBACK_LISTENER_MISSING');
    return {
      url: `http://127.0.0.1:${address.port}`,
      handlers: runtime.handlers,
      services: runtime.services,
      identity: runtime.identity,
      async close() { await app.close(); await runtime.close(); },
    };
  } catch (error) {
    await app.close();
    await runtime.close();
    throw error;
  }
}

/** E2E never starts destructive cleanup or remote migration effects. */
function createDisabledPurgeProviders(): TenantPurgeProviders {
  const unknown = async () => ({ status: 'UNKNOWN' as const });
  return {
    dataProviderId: 'e2e-disabled', secretProviderId: 'e2e-disabled',
    moduleHooks: { async lookup() { return { status: 'UNKNOWN' }; }, execute: unknown },
    dataCleanup: { async lookup() { return { status: 'UNKNOWN' }; }, execute: unknown },
    secretCleanup: { async lookup() { return { status: 'UNKNOWN' }; }, execute: unknown },
  };
}

function createDisabledMigrationProvider(): IsolationMigrationProvider {
  return {
    async lookupCopy() { return { status: 'UNKNOWN' }; },
    async copyDataset() { return { status: 'UNKNOWN' }; },
    async lookupRollbackCopy() { return { status: 'UNKNOWN' }; },
    async copyDatasetBack() { return { status: 'UNKNOWN' }; },
    async verifyDataset() { return { status: 'UNKNOWN' }; },
    async verifyDatasetBack() { return { status: 'UNKNOWN' }; },
    async verifyTarget() { return { status: 'UNKNOWN' }; },
  };
}
