import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as postgres from '@ts-foundation/tenant-postgres';
import * as core from '@ts-foundation/tenant-core';
import * as contracts from '@ts-foundation/tenant-contracts';
import * as nest from '@ts-foundation/tenant-nestjs';
import * as fastifyAdapter from '@ts-foundation/tenant-fastify';
import * as reactAdmin from '@ts-foundation/tenant-react';
import * as runtimeNode from '@ts-foundation/tenant-runtime-node';
import type { SecretIntent as PublicSecretIntent, SecretStore as PublicSecretStore } from '@ts-foundation/tenant-core';
import type { ProvisioningResourceProvider } from '@ts-foundation/tenant-core';
import type { TenantFastifyInvocation } from '@ts-foundation/tenant-fastify';

type Assert<T extends true> = T;
type SecretStoreReadAbsent = Assert<'read' extends keyof PublicSecretStore ? false : true>;
type SecretPayloadAbsent = Assert<Extract<keyof PublicSecretIntent, 'secret' | 'secretValue' | 'ciphertext' | 'hash'> extends never ? true : false>;
type ProviderDeleteAbsent = Assert<'delete' extends keyof ProvisioningResourceProvider ? false : true>;
const publicSecretTypeChecks: [SecretStoreReadAbsent, SecretPayloadAbsent, ProviderDeleteAbsent] = [true, true, true];
const publicFastifyInvocationTypeCheck: TenantFastifyInvocation | undefined = undefined;

test('internal business authorization query is not exposed outside the security barrier', () => {
  assert.equal('authorizeBusinessPermit' in postgres, false);
});

test('tenant core exposes the state policy without a provider read or secret payload type', () => {
  assert.equal(typeof core.transitionSecretIntent, 'function');
  assert.deepEqual(publicSecretTypeChecks, [true, true, true]);
  assert.equal(publicFastifyInvocationTypeCheck, undefined);
});

test('Node runtime exposes the canonical safe identifier validator', () => {
  assert.equal(typeof runtimeNode.isIdentifier, 'function');
  assert.equal(runtimeNode.isIdentifier('worker:one-2.test_name'), true);
  assert.equal(runtimeNode.isIdentifier('bad subject'), false);
});

test('tenant postgres exposes the bounded config page API binding', () => {
  assert.equal(typeof postgres.PgConfigNodeService, 'function');
  assert.equal(typeof postgres.createTenantConfigApiHandlers, 'function');
});

test('tenant registry exposes fixed bounded listing facades for tenant and tree pages', () => {
  assert.equal(typeof postgres.PgTenantRegistryService, 'function');
  assert.equal(typeof postgres.PgTenantRegistryService.prototype.listManaged, 'function');
  assert.equal(typeof postgres.PgTenantRegistryService.prototype.listTreePage, 'function');
  assert.equal(typeof postgres.createTenantRegistryApiHandlers, 'function');
  assert.equal(typeof postgres.PgTenantLifecycleService.prototype.activate, 'function');
  assert.equal(typeof postgres.PgTenantLifecycleService.prototype.deactivate, 'function');
  assert.equal(typeof postgres.PgTenantLifecycleService.prototype.archive, 'function');
  assert.equal(typeof postgres.PgTenantLifecycleService.prototype.restore, 'function');
  assert.equal(typeof postgres.PgTenantLifecycleService.prototype.preparePurge, 'function');
  assert.equal(typeof postgres.PgTenantLifecycleService.prototype.confirmPurge, 'function');
  assert.equal(typeof postgres.createTenantLifecycleApiHandlers, 'function');
});

test('tenant administrator creation is exposed only through the fixed PostgreSQL facade', () => {
  assert.equal(typeof postgres.PgAdministratorService, 'function');
  assert.equal(typeof postgres.PgAdministratorService.prototype.grantAdministrator, 'function');
  assert.equal(typeof postgres.PgAdministratorService.prototype.listTenantAdministrators, 'function');
  assert.equal(typeof postgres.PgAdministratorService.prototype.updateAdministrator, 'function');
  assert.equal(typeof postgres.PgAdministratorService.prototype.revokeAdministrator, 'function');
  assert.equal(typeof postgres.createTenantAdministratorApiHandlers, 'function');
});

test('tenant contracts expose the typed HTTP client, neutral dispatcher and reviewed OpenAPI surface', async () => {
  assert.equal(typeof contracts.TenantApiClient, 'function');
  assert.equal(typeof contracts.dispatchTenantApi, 'function');
  assert.equal(typeof contracts.normalizeTenantApiError, 'function');
  assert.equal(contracts.tenantApiOperations.length, 55);
  const openapi = await import('@ts-foundation/tenant-contracts/openapi.json', { with: { type: 'json' } });
  assert.equal(openapi.default.openapi, '3.1.0');
  assert.equal(Object.keys(openapi.default.paths).length, 34);
});

test('tenant contracts provide a lightweight domain-only runtime entry', async () => {
  const domain = await import('@ts-foundation/tenant-contracts/domain');
  assert.equal(typeof domain.tenantCreateSchema.parse, 'function');
  assert.equal('tenantApiOpenApi' in domain, false);
  assert.equal('tenantApiOperations' in domain, false);
});

test('React management UI exposes host-mounted routes without owning authentication', () => {
  assert.equal(typeof reactAdmin.TenantAdminApp, 'function');
  assert.equal(typeof reactAdmin.TenantAdminRoutes, 'function');
  assert.equal(typeof reactAdmin.createSameOriginTenantTransport, 'function');
});

test('provisioning plans expose fixed Core and PostgreSQL facades, not persistence internals', () => {
  assert.equal(typeof core.ProvisioningPlanService, 'function');
  assert.equal(typeof postgres.PgProvisioningPlanService, 'function');
  assert.equal('PgProvisioningPlanRepository' in postgres, false);
  assert.equal('PgProvisioningPlanUnitOfWork' in postgres, false);
});

test('Core provisioning steps are public without exposing any destructive provider capability', () => {
  assert.equal(typeof core.ProvisioningResourceService, 'function');
  assert.equal(typeof core.deriveProvisioningOperationKey, 'function');
  assert.equal(typeof core.normalizeProvisioningProof, 'function');
  assert.equal('PgProvisioningResourceRepository' in postgres, false);
  assert.equal('PgProvisioningResourceUnitOfWork' in postgres, false);
  assert.deepEqual(publicSecretTypeChecks, [true, true, true]);
});

test('PostgreSQL provisioning exposes a fixed provider facade and keeps resource administration internals private', () => {
  assert.equal(typeof postgres.PgTenantDatabaseProvider, 'function');
  assert.equal(typeof postgres.PgProvisioningCompletionService, 'function');
  assert.equal(typeof postgres.PgProvisioningCompletionService.prototype.complete, 'function');
  const provider = postgres.PgTenantDatabaseProvider.prototype;
  for (const method of ['create', 'lookup', 'adopt', 'applyApprovedMigrations', 'verify']) assert.equal(typeof provider[method as keyof typeof provider], 'function');
  for (const method of ['delete', 'drop', 'dropDatabase', 'createDatabase']) assert.equal(method in provider, false);
  assert.equal('PgProvisioningResourceRepository' in postgres, false);
  assert.equal('PgProvisioningResourceUnitOfWork' in postgres, false);
});

test('workflow recovery exports only fixed runner and handoff facades', () => {
  assert.equal(typeof core.ProvisioningWorkflowRunner, 'function');
  assert.equal(typeof postgres.PgProvisioningWorkflowService, 'function');
  assert.equal(typeof postgres.PgProvisioningWorkflowService.prototype.runNext, 'function');
  assert.equal(typeof postgres.PgProvisioningWorkflowService.prototype.reconcileCreateWithEvidence, 'function');
  assert.equal(typeof postgres.PgProvisioningHandoffService, 'function');
  assert.equal(typeof postgres.PgProvisioningHandoffService.prototype.handoff, 'function');
  for (const name of ['PgProvisioningWorkflowClaimRepository', 'PgProvisioningResourceRepository',
    'PgProvisioningResourceUnitOfWork']) assert.equal(name in postgres, false);
});

test('isolation migration exposes a fixed PostgreSQL service and keeps repositories private', () => {
  assert.equal(typeof core.IsolationMigrationRunner, 'function');
  assert.equal(typeof postgres.PgIsolationMigrationService, 'function');
  for (const method of ['start', 'claim', 'runNext']) assert.equal(typeof postgres.PgIsolationMigrationService.prototype[method as keyof typeof postgres.PgIsolationMigrationService.prototype], 'function');
  assert.equal('PgIsolationMigrationRepository' in postgres, false);
});

test('PostgreSQL build imports Core through its package export, not a sibling source path', () => {
  const repository = readFileSync('packages/tenant-postgres/dist/isolation-migration-repository.js', 'utf8');
  assert.doesNotMatch(repository, /\.\.\/\.\.\/tenant-core\/src\//);
  assert.match(repository, /from ['"]@ts-foundation\/tenant-core['"]/);
});

test('tenant Core source has no PostgreSQL driver import', () => {
  const sourceFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
  const forbiddenImports = sourceFiles('packages/tenant-core/src').filter(path =>
    /from\s+['"]pg['"]/.test(readFileSync(path, 'utf8')));
  assert.deepEqual(forbiddenImports, []);
});

test('PostgreSQL business permits expose receipt-bound effect execution and reconciliation', () => {
  const service = postgres.PgBusinessPermitService.prototype;
  assert.equal(typeof postgres.PgBusinessPermitService, 'function');
  assert.equal('runAuthorizedOperation' in service, true);
  assert.equal('runAuthorizedEffect' in service, true);
  assert.equal('reconcileEffect' in service, true);
});

test('authorized database steps expose only the bounded runner and safe error contract', () => {
  const service = postgres.PgBusinessPermitService.prototype;
  assert.equal(typeof service.runAuthorizedSteps, 'function');
  assert.equal(typeof postgres.AuthorizedStepsError, 'function');
  assert.equal('PgSecurityBarrier' in postgres, false);
  assert.equal('getAuthorizedOperationFailure' in postgres, false);
});

test('authorized external effect steps expose the registered-provider runner without internal registry helpers', () => {
  const service = postgres.PgBusinessPermitService.prototype;
  assert.equal(typeof service.runAuthorizedEffectSteps, 'function');
  assert.equal('hasEffectProvider' in service, false);
  assert.equal(typeof postgres.AuthorizedEffectStepsError, 'function');
  assert.equal('isRegisteredEffectProvider' in postgres, false);
});

test('PostgreSQL membership revocation exposes a fixed facade, not caller-controlled security callbacks', () => {
  assert.equal(typeof postgres.PgMembershipService, 'function');
  assert.equal('PgSecurityChangeCoordinator' in postgres, false);
});

test('PostgreSQL tenant move exposes a fixed factory while keeping its security coordinator private', () => {
  assert.equal(typeof postgres.createPgTenantMoveApiService, 'function');
  assert.equal('PgSecurityChangeCoordinator' in postgres, false);
});

test('business grant revocation exposes a fixed actor-authorized facade', () => {
  assert.equal(typeof postgres.PgAccessGrantAdministrationService, 'function');
  assert.equal(typeof postgres.PgAccessGrantAdministrationService.prototype.revokeGrant, 'function');
  assert.equal(typeof postgres.PgAccessGrantAdministrationService.prototype.resumeRevokeGrant, 'function');
  assert.equal('PgSecurityChangeCoordinator' in postgres, false);
});

test('business grant issuance requires the host authority adapter and exposes a fixed facade', () => {
  assert.equal(typeof postgres.PgAccessGrantIssuanceService, 'function');
  assert.equal('PgBusinessGrantRepository' in postgres, false);
});

test('subject disable is exposed only through an actor-authorized facade', () => {
  assert.equal('disableSubject' in postgres.PgSessionIdentityAdapter.prototype, false);
  assert.equal(typeof postgres.PgIdentityAdministrationService, 'function');
  assert.equal(typeof postgres.PgIdentityAdministrationService.prototype.revokeSession, 'function');
  assert.equal(typeof postgres.PgIdentityAdministrationService.prototype.resumeRevokeSession, 'function');
  assert.equal('PgSecurityChangeCoordinator' in postgres, false);
});

test('configuration management exposes a fixed facade without repository or UoW internals', () => {
  assert.equal(typeof postgres.PgConfigNodeService, 'function');
  assert.equal(typeof postgres.PgConfigNodeService.prototype.createGroup, 'function');
  assert.equal(typeof postgres.PgConfigNodeService.prototype.setValue, 'function');
  assert.equal(typeof postgres.PgConfigNodeService.prototype.clearValue, 'function');
  assert.equal(typeof postgres.PgConfigNodeService.prototype.unsetValue, 'function');
  assert.equal(typeof postgres.PgConfigNodeService.prototype.listConfigGroup, 'function');
  assert.equal(typeof postgres.PgConfigNodeService.prototype.resolveConfig, 'function');
  assert.equal('PgConfigNodeRepository' in postgres, false);
  assert.equal('PgConfigNodeUnitOfWork' in postgres, false);
});

test('third-party mapping exposes the safe core facade and strict public schemas only', () => {
  assert.equal(typeof core.ThirdMappingService, 'function');
  assert.equal(typeof core.resolveThirdMappingEffective, 'function');
  assert.equal(typeof contracts.thirdMappingCreateSchema, 'object');
  assert.equal(typeof contracts.thirdMappingUpdateSchema, 'object');
  assert.equal('ThirdMappingRepository' in core, false);
  assert.equal('ThirdMappingUnitOfWork' in core, false);
});

test('third-party PostgreSQL integration exports only the fixed management facade', async () => {
  const pg = await import('@ts-foundation/tenant-postgres');
  assert.equal(typeof pg.PgThirdMappingService, 'function');
  assert.equal('PgThirdMappingRepository' in pg, false);
  assert.equal('PgThirdMappingUnitOfWork' in pg, false);
});

test('platform registry PostgreSQL integration exposes only the fixed facade', async () => {
  const pg = await import('@ts-foundation/tenant-postgres');
  assert.equal(typeof pg.PgRegistryService, 'function');
  assert.equal(typeof pg.createPlatformRegistryApiHandlers, 'function');
  assert.equal('PgRegistryRepository' in pg, false);
  assert.equal('PgRegistryUnitOfWork' in pg, false);
});

test('Nest HTTP adapter publishes its module and exhaustive operation binding contract', () => {
  assert.equal(typeof nest.TenantNestModule, 'function');
  assert.equal(typeof nest.TenantNestBootstrapService, 'function');
  assert.equal(typeof nest.TenantApiIdentityGuard, 'function');
  assert.equal(typeof nest.TenantApiExceptionFilter, 'function');
  assert.equal(typeof nest.createTenantApiExecutor, 'function');
  assert.equal(typeof postgres.PgTenantBootstrapService, 'function');
  assert.equal(typeof postgres.PgTenantRegistryService, 'function');
  assert.equal(typeof postgres.createTenantRegistryApiHandlers, 'function');
});

test('Fastify HTTP adapter publishes only its plugin and fixed handler-map factory', () => {
  assert.equal(typeof fastifyAdapter.tenantFastifyPlugin, 'function');
  assert.equal(typeof fastifyAdapter.createTenantFastifyExecutor, 'function');
  assert.equal(typeof fastifyAdapter.TenantFastifyAuthenticationError, 'function');
});

test('secret management exports the prepared-intent facade without persistence internals', async () => {
  assert.equal(typeof core.SecretIntentService,'function');
  assert.equal(typeof core.SecretIntentService.prototype.executeWrite,'function');
  assert.equal(typeof core.SecretIntentService.prototype.reconcileWrite,'function');
  assert.equal(typeof core.SecretIntentService.prototype.commitStored,'function');
  const pg=await import('@ts-foundation/tenant-postgres');
  assert.equal(typeof pg.PgSecretIntentService,'function');
  assert.equal(typeof pg.PgSecretIntentService.prototype.executeWrite,'function');
  assert.equal('PgSecretIntentRepository' in pg,false);
  assert.equal('PgSecretBindingRepository' in pg,false);
  assert.equal('PgSecretIntentUnitOfWork' in pg,false);
});

test('data plane exports expose fixed facades while keeping route issuance and pools internal', () => {
  assert.equal(typeof postgres.PgRoutePublisher.prototype.publish, 'function');
  assert.equal(typeof postgres.PgScopedDataService.prototype.runScopedTransaction, 'function');
  assert.equal(typeof postgres.PgDataEffectReconciler.prototype.reconcile, 'function');
  for (const name of ['issueRouteHandle', 'requireRouteHandle', 'PgRoutePoolManager', 'resolveRoute']) {
    assert.equal(name in postgres, false);
  }
});
