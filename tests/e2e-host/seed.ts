import { randomUUID } from 'node:crypto';
import type { OpaqueSecretRef, ProvisioningProviderInput, ProvisioningResourceProvider, TenantContext } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import type { Pool } from 'pg';
import { PgAdministratorService, PgProvisioningWorkflowService, PgRegistryService, PgSessionIdentityAdapter, PgTenantCreateProvisioningService } from '@ts-foundation/tenant-postgres';
import { PgRoutePublisher } from '@ts-foundation/tenant-postgres';
import { createTenantE2EFixtures } from './manifest.js';
import type { TenantE2EFixtures } from './manifest.js';
import { createE2EApplication } from './application.js';
import { assertTenantE2EFixturePreconditions } from './fixture-assertions.js';

export interface TenantE2ESeed {
  readonly fixtures: TenantE2EFixtures;
  readonly session: { readonly subjectId: string; readonly cookieValue: string };
  readonly scopeSwitcherSubjectId: string;
  readonly verify: () => Promise<void>;
}

export async function seedTenantE2E(pool: Pool): Promise<TenantE2ESeed> {
  const runId = randomUUID();
  const generated = createTenantE2EFixtures(runId);
  const identity = new PgSessionIdentityAdapter(pool);
  const subjectId = `e2e-owner-${runId}`;
  const scopeSwitcherSubjectId = `e2e-scope-switcher-${runId}`;
  await identity.registerSubject(subjectId);
  await identity.registerSubject(scopeSwitcherSubjectId);
  await pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['*']::text[],true,'ACTIVE',1)`, [`e2e-owner-grant-${runId}`, subjectId]);
  const credential = await identity.issueSession(subjectId, 30 * 60_000);
  const contextFactory = new TenantContextFactory(identity, { async assertCanSelect() {} });
  const platformActor = await contextFactory.create(credential, 'platform');
  const clock = { now: () => new Date().toISOString() };
  const platformRegistry = new PgRegistryService(pool, { clock });
  const moduleVersion = await platformRegistry.getTreeVersion(platformActor, 'MODULE');
  const provisioningModule = await platformRegistry.createModule(platformActor, { parentId: null, name: `e2e-provisioning-${runId}`,
    orderKey: 'e2e-provisioning', expectedTreeVersion: moduleVersion, code: `e2e-provisioning-${runId}`,
    serviceName: 'tenant-e2e', description: null });
  const tenantCreator = new PgTenantCreateProvisioningService(pool, { clock, planFactory: () => ({
    targetKind: 'CREATE_NEW', providerId: 'postgres', targetRef: 'local-test-only', migrationPolicyId: 'e2e-noop-v1',
    routes: [{ moduleId: provisioningModule.node.id, alias: 'default', expectedBindingVersion: null }],
  }) });
  const workflow = new PgProvisioningWorkflowService(pool, { clock, nextId: randomUUID, provider: e2eProvisioningProvider(runId) });
  const provisionTenant = async (name: string, parentId: string | null, createActor: TenantContext) => {
    const tenant = await tenantCreator.create(createActor, { name: `e2e-${name}-${runId}`, parentId,
      isolationMode: 'SHARED', idempotencyKey: `e2e-create-${name}-${runId}`, requestId: `e2e-request-${name}-${runId}` });
    const row = await pool.query<{ id: string }>("SELECT id FROM foundation.workflow WHERE tenant_id=$1 AND type='PROVISION'", [tenant.id]);
    if (row.rowCount !== 1) throw new Error('E2E_PROVISIONING_WORKFLOW_MISSING');
    const tenantActor = await contextFactory.create(credential, tenant.id);
    const workerId = `e2e-worker-${name}-${runId}`;
    const expected = ['CREATE', 'MIGRATE', 'VERIFY'] as const;
    for (const step of expected) {
      const result = await workflow.runNext(tenantActor, row.rows[0]!.id, workerId);
      if (result.status !== 'STEP_COMPLETED' || result.step !== step) {
        throw new Error(`E2E_PROVISIONING_STEP_FAILED:${name}:${step}:${result.status}`);
      }
    }
    const completed = await workflow.runNext(tenantActor, row.rows[0]!.id, workerId);
    if (completed.status !== 'COMPLETE') throw new Error(`E2E_PROVISIONING_COMPLETION_FAILED:${name}:${completed.status}`);
    return tenant;
  };
  const root = await provisionTenant('root', null, platformActor);
  const createChild = async (name: string, parentId = root.id) => provisionTenant(name, parentId,
    { ...platformActor, selectedTenantId: parentId });

  const oldMoveParent = await createChild('move-old-parent');
  const moveTarget = await createChild('move-target');
  const moveTenant = await createChild('move-source', oldMoveParent.id);
  const e10OldParent = await createChild('e10-old-parent');
  const e10MoveTenant = await createChild('e10-source', e10OldParent.id);
  const e10MoveTarget = await createChild('e10-target');
  const entities = {
    CREATE_PARENT_ID: await createChild('create-parent'),
    MEMBER_TENANT_ID: await createChild('member'), GRANT_TENANT_ID: await createChild('grant'),
    CONFIG_TENANT_ID: await createChild('config'),
    ROUTE_TENANT_ID: await createChild('route'), PURGE_TENANT_ID: await createChild('purge'),
    AUDIT_TENANT_ID: await createChild('audit'), SCOPE_SWITCH_SOURCE_ID: await createChild('scope-source'),
    SCOPE_SWITCH_TARGET_ID: await createChild('scope-target'),
  };
  const unauthorizedScopeTenant = await createChild('scope-switch-hidden');
  const allTenantIds = [root.id, oldMoveParent.id, moveTarget.id, moveTenant.id, e10OldParent.id, e10MoveTenant.id,
    e10MoveTarget.id, unauthorizedScopeTenant.id, ...Object.values(entities).map(item => item.id)];
  const fixtures: TenantE2EFixtures = {
    ...generated,
    CREATE_PARENT_ID: entities.CREATE_PARENT_ID.id,
    MOVE_TENANT_ID: moveTenant.id,
    MOVE_TARGET_PARENT_ID: moveTarget.id,
    E10_MOVE_TENANT_ID: e10MoveTenant.id,
    E10_MOVE_TARGET_PARENT_ID: e10MoveTarget.id,
    MEMBER_TENANT_ID: entities.MEMBER_TENANT_ID.id,
    GRANT_TENANT_ID: entities.GRANT_TENANT_ID.id,
    // The tenant-scoped grant endpoint requires body.targetTenantId to match the path tenant.
    GRANT_TARGET_ID: entities.GRANT_TENANT_ID.id,
    CONFIG_TENANT_ID: entities.CONFIG_TENANT_ID.id,
    ROUTE_TENANT_ID: entities.ROUTE_TENANT_ID.id,
    PURGE_TENANT_ID: entities.PURGE_TENANT_ID.id,
    AUDIT_TENANT_ID: entities.AUDIT_TENANT_ID.id,
    SCOPE_SWITCH_SOURCE_ID: entities.SCOPE_SWITCH_SOURCE_ID.id,
    SCOPE_SWITCH_TARGET_ID: entities.SCOPE_SWITCH_TARGET_ID.id,
    SCOPE_SWITCH_UNAUTHORIZED_ID: unauthorizedScopeTenant.id,
  };
  const actor = await contextFactory.create(credential, root.id);
  const app = createE2EApplication(pool, {
    subjectId, initialTenantId: root.id, provisioningModuleId: provisioningModule.node.id, secretRefs: {
    CONFIG: 'opaque-e2e-ref-' + runId + '-config',
    DATA_SOURCE: 'opaque-e2e-ref-' + runId + '-datasource',
    THIRD_PARTY_MAPPING: 'opaque-e2e-ref-' + runId + '-third-mapping',
  },
    profiles: { 'scope-switcher': { subjectId: scopeSwitcherSubjectId, initialTenantId: entities.SCOPE_SWITCH_SOURCE_ID.id } },
  });

  await identity.registerSubject(fixtures.MEMBER_SUBJECT_PREFIX);
  await identity.registerSubject(fixtures.GRANT_SUBJECT_ID);
  const administrators = new PgAdministratorService(pool);
  await administrators.grantAdministrator(actor, {
    subjectId, scope: { type: 'SUBTREE', tenantId: oldMoveParent.id }, actions: ['tenant:manage-children'], isOwner: false,
  });
  for (const tenantId of [entities.SCOPE_SWITCH_SOURCE_ID.id, entities.SCOPE_SWITCH_TARGET_ID.id]) {
    await administrators.grantAdministrator(actor, {
      subjectId: scopeSwitcherSubjectId, scope: { type: 'SUBTREE', tenantId }, actions: ['tenant:read'], isOwner: false,
    });
  }

  const config = app.services.config;
  await createTenantConfig(config, actor, root.id, fixtures.CONFIG_NAME, fixtures.CONFIG_NAMESPACE, fixtures.CONFIG_KEY, 'inherited-value');
  fixtures.CONFIG_GROUP_ID = await createTenantConfigGroup(config, actor, entities.CONFIG_TENANT_ID.id, fixtures.CONFIG_NAME);
  await createTenantConfig(config, actor, oldMoveParent.id, `old-${fixtures.CONFIG_NAME}`, fixtures.CONFIG_NAMESPACE, `${fixtures.CONFIG_KEY}-move`, 'old-source');
  await createTenantConfig(config, actor, moveTarget.id, `new-${fixtures.CONFIG_NAME}`, fixtures.CONFIG_NAMESPACE, `${fixtures.CONFIG_KEY}-move`, 'new-source');
  await seedPublishedRoute(pool, app.services.platformRegistry, app.services.moduleRoutes, actor, entities.ROUTE_TENANT_ID.id, runId);

  await pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,version,request_id)
    VALUES($1,$2,'TENANT_PURGE','FAILED','DATA_CLEANUP',1,1,$3)`, [fixtures.FAILED_JOB_ID, entities.ROUTE_TENANT_ID.id, `e2e-request-${runId}`]);
  const purgeTenantVersion = await pool.query<{ version: number | string }>(
    'SELECT version FROM foundation.tenant WHERE id=$1', [entities.PURGE_TENANT_ID.id]);
  if (purgeTenantVersion.rowCount !== 1) throw new Error('E2E_PURGE_TENANT_MISSING');
  const purgeCandidate = await app.services.tenantLifecycle.deactivate(
    actor, entities.PURGE_TENANT_ID.id, Number(purgeTenantVersion.rows[0]!.version), `e2e-deactivate-${runId}`);
  await app.services.tenantLifecycle.archive(
    actor, entities.PURGE_TENANT_ID.id, purgeCandidate.version, `e2e-archive-${runId}`);
  await pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
    VALUES($1,$2,1,$3,$4,$5,clock_timestamp())`, [
    `e2e-audit-${runId}`, `tenant:${entities.AUDIT_TENANT_ID.id}`, subjectId, fixtures.AUDIT_ACTION, `e2e-audit-request-${runId}`,
  ]);

  return {
    fixtures,
    session: { subjectId, cookieValue: credential },
    scopeSwitcherSubjectId,
    async verify() {
      await assertTenantE2EFixturePreconditions({ pool, fixtures, tenantIds: allTenantIds, subjectId,
        moveSourceId: moveTenant.id, moveTargetId: moveTarget.id, moveAdminScopeId: oldMoveParent.id,
        actor, services: app.services, runId });
    },
  };
}

/** Deterministic local provider: it simulates receipts and never opens or mutates a tenant database. */
function e2eProvisioningProvider(runId: string): ProvisioningResourceProvider {
  const resourceRef = (input: ProvisioningProviderInput) => `e2e-resource-${runId}-${input.tenantId}`;
  const secretRef = (input: ProvisioningProviderInput) => `opaque-e2e-runtime-${runId}-${input.tenantId}` as OpaqueSecretRef;
  return {
    async create(input) { return { status: 'CONFIRMED', resourceRef: resourceRef(input), ownership: 'CREATED_BY_JOB',
      runtimeSecretRef: secretRef(input), receiptRef: `e2e-create-${input.tenantId}` }; },
    async lookup(input) { return { status: 'CONFIRMED', resourceRef: resourceRef(input), ownership: 'CREATED_BY_JOB',
      runtimeSecretRef: secretRef(input), receiptRef: `e2e-lookup-${input.tenantId}` }; },
    async adopt(input) { return { status: 'CONFIRMED', resourceRef: resourceRef(input), ownership: 'ADOPTED_EXTERNAL',
      runtimeSecretRef: secretRef(input), receiptRef: `e2e-adopt-${input.tenantId}` }; },
    async applyApprovedMigrations(input) { return { status: 'CONFIRMED', receiptRef: `e2e-migrate-${input.tenantId}` }; },
    async verify(input) { return { status: 'CONFIRMED', receiptRef: `e2e-verify-${input.tenantId}`,
      proof: { schemaVersion: 1, runtimeRole: `e2e_runtime_${input.tenantId.slice(0, 48)}` } }; },
  };
}

async function seedPublishedRoute(pool: Pool, registry: ReturnType<typeof createE2EApplication>['services']['platformRegistry'],
  bindings: ReturnType<typeof createE2EApplication>['services']['moduleRoutes'], actor: TenantContext, tenantId: string, runId: string): Promise<void> {
  const moduleVersion = await registry.getTreeVersion(actor, 'MODULE');
  const module = await registry.createModule(actor, { parentId: null, name: `e2e-module-${runId}`, orderKey: 'e2e',
    expectedTreeVersion: moduleVersion, code: `e2e-${runId}`, serviceName: 'tenant-e2e', description: null });
  const datasourceVersion = await registry.getTreeVersion(actor, 'DATASOURCE');
  const source = await registry.createDatasourceSource(actor, { parentId: null, name: `e2e-source-${runId}`, orderKey: 'e2e',
    expectedTreeVersion: datasourceVersion, adapterType: 'postgres', description: null });
  const alias = 'e2e-default';
  await bindings.create(actor, { tenantId, moduleId: module.node.id, alias, sourceId: source.node.id,
    fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null });
  await new PgRoutePublisher(pool).publish(actor, { tenantId, moduleId: module.node.id, alias });
}

async function createTenantConfig(service: ReturnType<typeof createE2EApplication>['services']['config'], actor: TenantContext,
  tenantId: string, name: string, namespace: string, key: string, value: string): Promise<string> {
  const scope = { type: 'TENANT' as const, tenantId };
  const group = await service.createGroup(actor, { scope, parentId: null, name: `${name}-group`, orderKey: 'a', expectedScopeVersion: 1 });
  await service.createValue(actor, { scope, parentId: group.id, name, orderKey: 'a', namespace, key,
    setting: { mode: 'SET', value }, expectedScopeVersion: 2 });
  return group.id;
}

async function createTenantConfigGroup(service: ReturnType<typeof createE2EApplication>['services']['config'], actor: TenantContext,
  tenantId: string, name: string): Promise<string> {
  const scope = { type: 'TENANT' as const, tenantId };
  const group = await service.createGroup(actor, { scope, parentId: null, name: `${name}-group`, orderKey: 'a', expectedScopeVersion: 1 });
  return group.id;
}
