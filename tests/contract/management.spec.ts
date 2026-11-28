import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registryDatasourceGroupCreateSchema, registryDatasourceSourceCreateSchema, registryModuleCreateSchema, registryResourceCreateSchema, registryUpdateSchema, thirdMappingCreateSchema, thirdMappingDisableSchema, thirdMappingUpdateSchema, thirdMappingViewSchema } from '../../packages/tenant-contracts/src/index.js';
import { tenantApiOpenApi } from '../../packages/tenant-contracts/src/api-contract.js';
import { dispatchTenantApi } from '../../packages/tenant-contracts/src/api-handler.js';
import { tenantApiOperationById, tenantApiOperations, tenantApiRequestBodySchema } from '../../packages/tenant-contracts/src/api-operation.js';
import type { TenantContext } from '../../packages/tenant-core/src/index.js';
import type { PgAdministratorService } from '../../packages/tenant-postgres/src/index.js';

const legacyAdministratorRevocationCall = (service: PgAdministratorService, actor: TenantContext) =>
  service.revokeAdministrator(actor, 'administrator-id');
void legacyAdministratorRevocationCall;

const safeView = {
  sourceTenantId: 'tenant-a',
  mapping: {
    id: 'mapping-a', tenantId: 'tenant-a', systemCode: 'billing', systemName: 'Billing', parameterName: 'tenant',
    externalTenantId: 'external-a', externalTenantCode: 'code-a', externalTenantName: 'name-a',
    secretConfigured: false, state: 'ACTIVE', version: 1,
  },
};

test('third-party mapping view validates a safe mapping and source tenant', () => {
  assert.deepEqual(thirdMappingViewSchema.parse(safeView), safeView);
  const described = { ...safeView, mapping: { ...safeView.mapping, description: 'Mapping notes' } };
  assert.deepEqual(thirdMappingViewSchema.parse(described), described);
  assert.equal(thirdMappingViewSchema.safeParse({ ...safeView, mapping: { ...safeView.mapping, description: null } }).success, true);
  assert.equal(thirdMappingViewSchema.safeParse({ ...safeView, mapping: { ...safeView.mapping, description: 'x'.repeat(2_001) } }).success, false);
  assert.equal(thirdMappingViewSchema.safeParse({ ...safeView, mapping: { ...safeView.mapping, externalTenantId: undefined } }).success, false);
  assert.equal(thirdMappingViewSchema.safeParse({ ...safeView, sourceTenantId: '' }).success, false);
});

test('third-party mapping view rejects secret material and unknown fields', () => {
  for (const field of ['secret', 'secretRef', 'secretHash', 'thirdTenantSecret', 'password']) {
    const unsafe = { ...safeView, mapping: { ...safeView.mapping, [field]: 'sensitive' } };
    assert.equal(thirdMappingViewSchema.safeParse(unsafe).success, false, `must reject ${field}`);
  }
  assert.equal(thirdMappingViewSchema.safeParse({ ...safeView, sourceTenantId: 'different-tenant' }).success, false);
});

test('third-party mapping write schemas reject secret fields and require optimistic version on update', () => {
  const create = { tenantId: 'tenant-a', systemCode: 'billing' };
  assert.equal(thirdMappingCreateSchema.safeParse(create).success, false);
  const routableCreate = { ...create, externalTenantId: 'external-a' };
  assert.equal(thirdMappingCreateSchema.safeParse(routableCreate).success, true);
  assert.equal(thirdMappingCreateSchema.safeParse({ ...routableCreate, description: 'x'.repeat(2_000) }).success, true);
  assert.equal(thirdMappingCreateSchema.safeParse({ ...routableCreate, description: null }).success, true);
  assert.equal(thirdMappingCreateSchema.safeParse({ ...routableCreate, externalTenantId: ' ' }).success, false);
  assert.equal(thirdMappingCreateSchema.safeParse({ ...routableCreate, description: 'x'.repeat(2_001) }).success, false);
  assert.equal(thirdMappingCreateSchema.safeParse({ ...routableCreate, secret: 'sensitive' }).success, false);
  assert.equal(thirdMappingUpdateSchema.safeParse({ ...routableCreate, expectedVersion: 1, systemName: null }).success, true);
  assert.equal(thirdMappingUpdateSchema.safeParse({ ...routableCreate, expectedVersion: 1, description: 'Updated notes' }).success, true);
  assert.equal(thirdMappingUpdateSchema.safeParse({ ...routableCreate, expectedVersion: 1, description: null }).success, true);
  assert.equal(thirdMappingUpdateSchema.safeParse(create).success, false);
  assert.equal(thirdMappingDisableSchema.safeParse({ ...create, expectedVersion: 1 }).success, true);
});

test('registry contracts strictly separate datasource group and source fields', () => {
  const base = { parentId: null, name: 'Orders', orderKey: '10', expectedTreeVersion: 1 };
  assert.equal(registryModuleCreateSchema.safeParse({ ...base, code: 'orders', serviceName: null, description: null }).success, true);
  assert.equal(registryDatasourceGroupCreateSchema.safeParse({ ...base, description: null }).success, true);
  assert.equal(registryDatasourceGroupCreateSchema.safeParse({ ...base, description: null, jdbcUrl: 'jdbc:secret' }).success, false);
  assert.equal(registryDatasourceSourceCreateSchema.safeParse({ ...base, adapterType: 'postgres', description: null }).success, true);
  const resource = { ...base, clientType: 'web', resType: 'menu', pagePath: '/orders', icon: null, glyph: null, description: null };
  assert.equal(registryResourceCreateSchema.safeParse(resource).success, true);
  assert.equal(registryResourceCreateSchema.safeParse({ ...resource, code: null }).success, true);
  assert.equal(registryResourceCreateSchema.safeParse({ ...resource, code: 'orders-menu' }).success, true);
  assert.equal(registryResourceCreateSchema.safeParse({ ...resource, code: '  ' }).success, false);
  assert.equal(registryResourceCreateSchema.safeParse({ ...resource, code: 7 }).success, false);
  assert.equal(registryDatasourceSourceCreateSchema.safeParse({ ...base, adapterType: 'postgres', description: null, secretRef: 'secret' }).success, false);
  assert.equal(registryDatasourceSourceCreateSchema.safeParse({ ...base, adapterType: 'postgres', description: '   ' }).success, false);
  assert.equal(registryDatasourceSourceCreateSchema.safeParse({ ...base, adapterType: 'postgres', description: null, poolPolicy: { maxPoolSize: 2, minIdle: 3 } }).success, false);
  assert.equal(registryDatasourceSourceCreateSchema.safeParse({ ...base, adapterType: 'postgres', description: null, poolPolicy: { maxPoolSize: Number.MAX_SAFE_INTEGER + 1 } }).success, false);
  assert.equal(registryModuleCreateSchema.safeParse({ ...base, code: '  ', serviceName: null, description: null }).success, false);
});

test('registry update contract requires a change and optimistic versions', () => {
  assert.equal(registryUpdateSchema.safeParse({ id: 'node', expectedNodeVersion: 1, expectedTreeVersion: 1 }).success, false);
  assert.equal(registryUpdateSchema.safeParse({ id: 'node', name: 'Renamed', expectedNodeVersion: 1, expectedTreeVersion: 1 }).success, true);
  const versioned = { id: 'node', expectedNodeVersion: 1, expectedTreeVersion: 1 };
  assert.equal(registryUpdateSchema.safeParse({ ...versioned, code: 'orders', serviceName: 'orders-api' }).success, true);
  assert.equal(registryUpdateSchema.safeParse({ ...versioned, clientType: 'web', pagePath: '/orders' }).success, true);
  assert.equal(registryUpdateSchema.safeParse({ ...versioned, adapterType: 'postgres', poolPolicy: { maxPoolSize: 8 } }).success, true);
  assert.equal(registryUpdateSchema.safeParse({ ...versioned, serviceName: 'orders-api', pagePath: '/orders' }).success, false);
});

test('grant creation schema does not advertise an unrelated expectedVersion precondition', () => {
  const schemas = tenantApiOpenApi.components.schemas as unknown as Record<string, { properties?: Record<string, unknown> }>;
  assert.equal('expectedVersion' in (schemas.GrantInput?.properties ?? {}), false);
});

test('public OpenAPI schemas cannot mutate the runtime validation contract', () => {
  const schemas = tenantApiOpenApi.components.schemas as unknown as Record<string, { additionalProperties?: boolean }>;
  const createSchema = schemas.TenantCreate;
  assert.ok(createSchema);
  assert.equal(Object.isFrozen(tenantApiOpenApi), true);
  assert.equal(Object.isFrozen(createSchema), true);
  assert.throws(() => { createSchema.additionalProperties = true; }, TypeError);
  assert.equal(createSchema.additionalProperties, false);
});

test('administrator creation schema leaves expectedVersion to versioned updates', () => {
  const schemas = tenantApiOpenApi.components.schemas as unknown as Record<string, { properties?: Record<string, unknown> }>;
  assert.equal('expectedVersion' in (schemas.AdminInput?.properties ?? {}), false);
  assert.equal('expectedVersion' in (schemas.AdminInputPatch?.properties ?? {}), true);
});

test('administrator API has no bulk mutation and rejects batch-shaped create payloads before dispatch', async () => {
  const adminOperations = tenantApiOperations.filter(operation => operation.path.includes('/administrators'));
  assert.equal(adminOperations.some(operation => /bulk|batch/i.test(`${operation.path} ${operation.operationId}`)), false);
  const operation = tenantApiOperationById.get('post_api_v1_tenants_tenantId_administrators');
  assert.ok(operation);
  const body = { subjectId: 'ordinary-member', managementActions: ['tenant:manage'], items: [{ scope: 'PLATFORM', actions: ['*'] }] };
  const schema = tenantApiRequestBodySchema(operation);
  assert.ok(schema);
  assert.equal(schema.safeParse(body).success, false);
  let dispatches = 0;
  const response = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants/tenant-a/administrators',
    headers: { 'Idempotency-Key': 'ordinary-member-bulk-probe' }, body, actor: {}, requestId: 'ordinary-member-bulk-probe' }, async () => {
    dispatches += 1;
    return { status: 201, body: {} };
  });
  assert.equal(response.status, 422);
  assert.equal((response.body as { code: string }).code, 'INVALID_INPUT');
  assert.equal(dispatches, 0);
});

test('module route creation and patch keep their distinct version contracts', () => {
  const schemas = tenantApiOpenApi.components.schemas as unknown as Record<string, { properties?: Record<string, unknown>; required?: readonly string[] }>;
  assert.equal('expectedVersion' in (schemas.RouteInput?.properties ?? {}), false);
  assert.equal(schemas.RouteInputPatch?.required?.includes('expectedVersion'), true);
});

test('third-party mapping creation does not accept an unrelated existing-record version', () => {
  const schemas = tenantApiOpenApi.components.schemas as unknown as Record<string, { properties?: Record<string, { writeOnly?: boolean }> }>;
  assert.equal('expectedVersion' in (schemas.ThirdInput?.properties ?? {}), false);
  assert.equal(schemas.ThirdInput?.properties?.secretRef?.writeOnly, true);
});

test('membership DELETE If-Match contract accepts only a quoted positive decimal version', () => {
  const paths = tenantApiOpenApi.paths as unknown as Record<string, { delete?: { parameters?: readonly { name: string; schema?: { pattern?: string } }[] } }>;
  const parameter = paths['/api/v1/tenants/{tenantId}/members/{recordId}']?.delete?.parameters?.find(item => item.name === 'If-Match');
  assert.equal(parameter?.schema?.pattern, '^"[1-9][0-9]*"$');
});

test('membership POST requires the idempotency key consumed by its handler', () => {
  const paths = tenantApiOpenApi.paths as unknown as Record<string, {
    post?: { operationId?: string; parameters?: readonly { name: string; in?: string; required?: boolean }[] };
  }>;
  const operation = paths['/api/v1/tenants/{tenantId}/members']?.post;
  assert.equal(operation?.operationId, 'post_api_v1_tenants_tenantId_members');
  assert.equal(operation?.parameters?.some(parameter => parameter.name === 'Idempotency-Key'
    && parameter.in === 'header' && parameter.required === true), true);
});

test('tenant read contract exposes derived availability and tree fields without requiring tree-only properties', () => {
  const schemas = tenantApiOpenApi.components.schemas as unknown as Record<string, {
    properties?: Record<string, { type?: string | readonly string[]; minimum?: number; enum?: readonly string[] }>;
    required?: readonly string[];
  }>;
  const tenant = schemas.Tenant;
  assert.equal(tenant?.properties?.effectiveActive?.type, 'boolean');
  assert.deepEqual(tenant?.properties?.blockingAncestorId?.type, ['string', 'null']);
  assert.equal(tenant?.properties?.depth?.minimum, 0);
  assert.deepEqual(tenant?.properties?.provisioningState?.enum, ['PENDING', 'PROVISIONING', 'READY', 'FAILED']);
  assert.equal(tenant?.required?.includes('effectiveActive'), true);
  assert.equal(tenant?.required?.includes('depth'), false);
});
