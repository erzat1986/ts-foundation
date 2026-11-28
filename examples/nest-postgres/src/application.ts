import { randomUUID } from 'node:crypto';
import { Controller, Get, Inject, Module, Param, Query, Req, UseFilters } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TenantError, type Clock, type GrantExpansionApprovalPolicy, type IsolationMigrationProvider, type ResolvedRoute,
  type IsolationMigrationRouteSnapshot, type TenantCreateProvisioningPlanFactory, type TenantPurgeProviders } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { tenantApiOperations } from '@ts-foundation/tenant-contracts';
import type { TenantHostIdentityVerifier } from '@ts-foundation/tenant-nestjs';
import type { IsolationMigrationTargetSourceResolver } from '@ts-foundation/tenant-postgres';
import {
  PgAccessGrantAdministrationService, PgAccessGrantIssuanceService, PgAdministratorService,
  PgConfigNodeService, PgDatasourceBindingService, PgIsolationMigrationService, PgManagementPolicy,
  PgMembershipService, PgRegistryService, PgTenantAuditQueryService, PgTenantCreateProvisioningService,
  PgTenantJobQueryService, PgTenantLifecycleService, PgTenantRegistryService,
  PgThirdMappingService, createPgTenantMoveApiService,
} from '@ts-foundation/tenant-postgres';
import { TenantApiExceptionFilter, TenantNestModule } from '@ts-foundation/tenant-nestjs';
import type { TenantApiHandlers, TenantNestRequest } from '@ts-foundation/tenant-nestjs';
import { createExampleHandlers, type ExampleHandlerServices } from './api-handlers.js';
import { createExampleIdentity } from './identity.js';
import { ExampleBusinessDataService, parseExamplePageRequest } from './business-data.js';
import { gateExampleHandlers } from './handler-capabilities.js';
import { EXAMPLE_ROUTES } from './example-contract.js';

export interface ExampleApplicationOptions {
  readonly grantExpansionApproval: GrantExpansionApprovalPolicy;
  readonly createBusinessPool: (route: ResolvedRoute) => Pool;
  readonly identityVerifier?: TenantHostIdentityVerifier;
  readonly clock?: Clock;
  readonly purgeProviders?: TenantPurgeProviders;
  readonly migrationProvider?: IsolationMigrationProvider;
  readonly migrationDatasetCatalog?: { listDatasetIds(routes: readonly IsolationMigrationRouteSnapshot[]): readonly string[] };
  readonly migrationTargetSourceResolver?: IsolationMigrationTargetSourceResolver;
  /** Host-supplied initial plan; omitted to keep database creation disabled in the example. */
  readonly tenantProvisioningPlanFactory?: TenantCreateProvisioningPlanFactory;
}

export interface ExampleApplication {
  readonly handlers: TenantApiHandlers;
  readonly services: ExampleHandlerServices;
  readonly identityVerifier: TenantHostIdentityVerifier;
  readonly businessData: ExampleBusinessDataService;
  listen(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

/** 通过已发布 package facade 组装 Nest + PostgreSQL 宿主。 */
export async function createExampleApplication(pool: Pool, options: ExampleApplicationOptions): Promise<ExampleApplication> {
  const clock = options.clock ?? { now: () => new Date().toISOString() };
  const management = new PgManagementPolicy(pool);
  const services: ExampleHandlerServices = {
    tenantCreate: new PgTenantCreateProvisioningService(pool, {
      clock,
      planFactory: createExampleTenantProvisioningPlanFactory(options.tenantProvisioningPlanFactory),
    }),
    tenantRegistry: new PgTenantRegistryService(pool, { clock }),
    tenantLifecycle: new PgTenantLifecycleService(pool, {
      clock, retention: { async getRetentionMs() { return 0; } }, providers: options.purgeProviders ?? createUnknownPurgeProviders(),
    }),
    tenantAudit: new PgTenantAuditQueryService(pool),
    tenantJobs: new PgTenantJobQueryService(pool),
    isolationMigration: new PgIsolationMigrationService(pool, {
      clock, leaseMs: 30_000, datasetCatalog: options.migrationDatasetCatalog ?? { listDatasetIds: () => [] },
      provider: options.migrationProvider ?? createUnknownMigrationProvider(),
      targetSourceResolver: options.migrationTargetSourceResolver ?? { async resolveTargetSourceIds() { return {}; } },
    }),
    config: new PgConfigNodeService(pool, { authorization: management, clock }),
    platformRegistry: new PgRegistryService(pool, { clock }),
    moduleRoutes: new PgDatasourceBindingService(pool, { clock }),
    administrators: new PgAdministratorService(pool),
    thirdMappings: new PgThirdMappingService(pool, { clock }),
    memberships: new PgMembershipService(pool),
    accessGrantIssuance: new PgAccessGrantIssuanceService(pool, { grantAuthorityPolicy: {
      async grantAuthority(actor, request) {
        await management.checkManagement(actor, request.targetTenantId, 'grant:manage');
        return { allowedTargets: [request.targetTenantId], resourceActions: { [request.resource]: [...request.actions] },
          includeDescendants: false, maxExpiresAt: new Date(Date.parse(clock.now()) + 30 * 24 * 60 * 60_000).toISOString(), allowSelfGrant: false };
      },
    } }),
    accessGrantAdministration: new PgAccessGrantAdministrationService(pool),
    moves: createPgTenantMoveApiService(pool, {
      clock, grantExpansionApproval: options.grantExpansionApproval, nextId: randomUUID,
    }),
  };
  const handlers = gateExampleHandlers(createExampleHandlers(services), {
    purge: options.purgeProviders !== undefined,
    isolationMigration: options.migrationProvider !== undefined && options.migrationDatasetCatalog !== undefined
      && options.migrationTargetSourceResolver !== undefined,
  });
  const identityVerifier = options.identityVerifier ?? createExampleIdentity(pool);
  const businessData = new ExampleBusinessDataService(pool, options.createBusinessPool);
  if (Object.keys(handlers).length !== tenantApiOperations.length) throw new Error('EXAMPLE_HANDLER_COUNT_INVALID');
  const identityToken = Symbol('example-identity-verifier');
  const businessDataToken = Symbol('example-business-data');
  class ExampleBusinessController {
    constructor(private readonly identity: TenantHostIdentityVerifier, private readonly data: ExampleBusinessDataService) {}
    async listOrders(request: TenantNestRequest, limit: unknown, cursor: unknown) {
      return this.data.listOrders(await this.identity.verify(request), parseExamplePageRequest(limit, cursor));
    }
    async exportOrders(request: TenantNestRequest, limit: unknown, cursor: unknown) {
      return this.data.exportOrders(await this.identity.verify(request), parseExamplePageRequest(limit, cursor));
    }
    async readOrderBatch(request: TenantNestRequest, ids: unknown) {
      if (typeof ids !== 'string') throw new TenantError('INVALID_INPUT');
      return this.data.readOrders(await this.identity.verify(request), ids.split(','));
    }
    async getOrder(request: TenantNestRequest, id: string) {
      const actor = await this.identity.verify(request);
      const result = await this.data.readOrder(actor, id);
      if (!result) throw new TenantError('NOT_FOUND');
      return result;
    }
    async listFiles(request: TenantNestRequest, limit: unknown, cursor: unknown) {
      return this.data.listFileMetadata(await this.identity.verify(request), parseExamplePageRequest(limit, cursor));
    }
    async exportFiles(request: TenantNestRequest, limit: unknown, cursor: unknown) {
      return this.data.exportFileMetadata(await this.identity.verify(request), parseExamplePageRequest(limit, cursor));
    }
    async getFile(request: TenantNestRequest, id: string) {
      const result = await this.data.readFileMetadata(await this.identity.verify(request), id);
      if (!result) throw new TenantError('NOT_FOUND');
      return result;
    }
  }
  Controller()(ExampleBusinessController);
  UseFilters(TenantApiExceptionFilter)(ExampleBusinessController);
  bindRoute(ExampleBusinessController.prototype, 'listOrders', Get(EXAMPLE_ROUTES.orders), [Req(), Query('limit'), Query('cursor')]);
  bindRoute(ExampleBusinessController.prototype, 'exportOrders', Get(EXAMPLE_ROUTES.ordersExport), [Req(), Query('limit'), Query('cursor')]);
  bindRoute(ExampleBusinessController.prototype, 'readOrderBatch', Get(EXAMPLE_ROUTES.ordersBatch), [Req(), Query('ids')]);
  bindRoute(ExampleBusinessController.prototype, 'getOrder', Get(EXAMPLE_ROUTES.orderById), [Req(), Param('id')]);
  bindRoute(ExampleBusinessController.prototype, 'listFiles', Get(EXAMPLE_ROUTES.files), [Req(), Query('limit'), Query('cursor')]);
  bindRoute(ExampleBusinessController.prototype, 'exportFiles', Get(EXAMPLE_ROUTES.filesExport), [Req(), Query('limit'), Query('cursor')]);
  bindRoute(ExampleBusinessController.prototype, 'getFile', Get(EXAMPLE_ROUTES.fileById), [Req(), Param('id')]);
  Inject(identityToken)(ExampleBusinessController, undefined, 0);
  Inject(businessDataToken)(ExampleBusinessController, undefined, 1);
  class ExampleHostModule {}
  Module({
    imports: [TenantNestModule.register({ identityVerifier, handlers })],
    controllers: [ExampleBusinessController],
    providers: [TenantApiExceptionFilter, { provide: identityToken, useValue: identityVerifier }, { provide: businessDataToken, useValue: businessData }],
  })(ExampleHostModule);
  const app = await NestFactory.create(ExampleHostModule, { logger: false });
  let closed = false;
  return {
    handlers,
    services,
    identityVerifier,
    businessData,
    async listen(port = 3000, host = '127.0.0.1') {
      if (closed) throw new Error('EXAMPLE_APPLICATION_CLOSED');
      if (!Number.isSafeInteger(port) || port < 0 || port > 65_535 || host !== '127.0.0.1') throw new Error('EXAMPLE_LISTENER_BOUNDARY');
      await app.listen(port, host);
      const address = app.getHttpServer().address() as { readonly address: string; readonly port: number } | null;
      if (!address || address.address !== '127.0.0.1' || !address.port) throw new Error('EXAMPLE_LISTENER_MISSING');
      return `http://127.0.0.1:${address.port}`;
    },
    async close() {
      if (closed) return;
      closed = true;
      await app.close();
      await businessData.close();
    },
  };
}

export function createExampleTenantProvisioningPlanFactory(factory?: TenantCreateProvisioningPlanFactory): TenantCreateProvisioningPlanFactory {
  return input => {
    if (!factory) throw new TenantError('CONFLICT');
    return factory(input);
  };
}

function bindRoute(target: object, name: string, route: MethodDecorator, parameters: ParameterDecorator[]): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  if (!descriptor) throw new Error(`EXAMPLE_ROUTE_METHOD_MISSING:${name}`);
  route(target, name, descriptor);
  parameters.forEach((parameter, index) => parameter(target, name, index));
}

function createUnknownPurgeProviders(): TenantPurgeProviders {
  const unknown = async () => ({ status: 'UNKNOWN' as const });
  return {
    dataProviderId: 'example-disabled', secretProviderId: 'example-disabled',
    moduleHooks: { async lookup() { return { status: 'UNKNOWN' }; }, execute: unknown },
    dataCleanup: { async lookup() { return { status: 'UNKNOWN' }; }, execute: unknown },
    secretCleanup: { async lookup() { return { status: 'UNKNOWN' }; }, execute: unknown },
  };
}

function createUnknownMigrationProvider(): IsolationMigrationProvider {
  return {
    async lookupCopy() { return { status: 'UNKNOWN' }; }, async copyDataset() { return { status: 'UNKNOWN' }; },
    async lookupRollbackCopy() { return { status: 'UNKNOWN' }; }, async copyDatasetBack() { return { status: 'UNKNOWN' }; },
    async verifyDataset() { return { status: 'UNKNOWN' }; }, async verifyDatasetBack() { return { status: 'UNKNOWN' }; },
    async verifyTarget() { return { status: 'UNKNOWN' }; },
  };
}
