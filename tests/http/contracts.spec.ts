import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  TenantApiClient,
  apiComponentSchema,
  apiJsonSchema,
  dispatchTenantApi,
  getTenantApiOpenApi,
  serializeTenantApiOpenApi,
  tenantApiOperationById,
  tenantApiOperations,
  tenantApiParameterSchema,
  tenantApiRequestBodySchema,
  tenantApiResponseSchema,
} from '@ts-foundation/tenant-contracts';

const actor = { subjectId: 'operator-1', sessionRef: 'session-1', identityVersion: 1, verifiedAt: '2026-11-20T00:00:00.000Z', selectedTenantId: 'tenant-1' };

test('OpenAPI contract contains all reviewed paths, operations, schemas and resolvable references', () => {
  const document = getTenantApiOpenApi();
  assert.equal(document.openapi, '3.1.0');
  assert.equal(Object.keys(document.paths).length, 34);
  assert.equal(tenantApiOperations.length, 55);
  assert.equal(Object.keys(document.components.schemas).length, 55);
  assert.ok(Object.hasOwn(document.components.schemas, 'TenantPatch'));
  assert.equal(Object.hasOwn(document.components.schemas, 'TenantPatchPatch'), false);
  assert.equal(new Set(tenantApiOperations.map(operation => operation.operationId)).size, 55);
  const schemaNames = new Set(Object.keys(document.components.schemas));
  const refs = JSON.stringify(document).matchAll(/#\/components\/schemas\/([^" ]+)/g);
  for (const [, name] of refs) assert.ok(schemaNames.has(name!), `missing schema reference ${name}`);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(document)));
  assert.equal(serializeTenantApiOpenApi(), `${JSON.stringify(document, null, 2)}\n`);
});

test('OpenAPI getter returns an isolated document snapshot', () => {
  const first = getTenantApiOpenApi();
  (first.paths as Record<string, unknown>)['/mutation-probe'] = {};
  assert.equal(Object.hasOwn(getTenantApiOpenApi().paths, '/mutation-probe'), false);
});

test('every component, parameter, request and response schema has a runtime validator', () => {
  const document = getTenantApiOpenApi();
  for (const name of Object.keys(document.components.schemas)) assert.ok(apiComponentSchema(name));
  for (const operation of tenantApiOperations) {
    for (const location of ['path', 'query', 'header']) assert.ok(tenantApiParameterSchema(operation, location).schema);
    assert.ok(operation.responses && Object.keys(operation.responses).length > 0, operation.operationId);
    if (tenantApiRequestBodySchema(operation)) assert.equal(operation.requestBody?.required, true, operation.operationId);
    for (const status of Object.keys(operation.responses)) assert.ok(tenantApiResponseSchema(operation, Number(status)) || !operation.responses[status]?.content?.['application/json']?.schema, `${operation.operationId} ${status}`);
  }
});

test('tenant lifecycle actions share the required VersionAction body across OpenAPI, SDK, and dispatch', async () => {
  const operationIds = [
    'post_api_v1_tenants_tenantId_activate',
    'post_api_v1_tenants_tenantId_deactivate',
    'post_api_v1_tenants_tenantId_archive',
    'post_api_v1_tenants_tenantId_restore',
  ] as const;
  const sent: Array<{ operationId: string; body?: unknown }> = [];
  const client = new TenantApiClient({ send: async request => {
    sent.push({ operationId: request.url.split('/').at(-1)!, body: request.body });
    throw new Error('capture-only transport');
  }});
  let dispatches = 0;
  for (const operationId of operationIds) {
    const operation = tenantApiOperationById.get(operationId);
    assert.ok(operation, operationId);
    assert.equal(operation.requestBody?.required, true, operationId);
    const jsonBody = operation.requestBody?.content?.['application/json'];
    assert.ok(jsonBody, operationId);
    assert.ok(jsonBody.schema, operationId);
    assert.equal(jsonBody.schema.$ref, '#/components/schemas/VersionAction', operationId);
    const schema = tenantApiRequestBodySchema(operation);
    assert.ok(schema, operationId);
    assert.equal(schema.safeParse({ expectedVersion: 1 }).success, true, operationId);
    assert.equal(schema.safeParse({}).success, false, operationId);
    for (const body of [{}, { expectedVersion: 0 }, { expectedVersion: 1.5 }, { expectedVersion: '1' }]) {
      assert.equal(schema.safeParse(body).success, false, `${operationId}: ${JSON.stringify(body)}`);
      const response = await dispatchTenantApi({ method: 'POST', url: `/api/v1/tenants/tenant-1/${operationId.split('_').at(-1)}`,
        headers: { 'Idempotency-Key': 'lifecycle-contract', 'content-type': 'application/json' }, body, actor: {}, requestId: 'req-invalid-version' }, async () => {
          dispatches += 1;
          return { status: 200, body: {} };
        });
      assert.equal(response.status, 422, operationId);
      assert.equal((response.body as { code: string }).code, 'INVALID_INPUT', operationId);
    }
    const action = operationId.split('_').at(-1)!;
    await assert.rejects(client.request({ operationId, path: { tenantId: 'tenant-1' }, headers: { 'Idempotency-Key': 'lifecycle-sdk' }, body: { expectedVersion: 1 } }),
      error => error instanceof Error && error.message === 'TRANSPORT_ERROR');
    const capturedRequest = sent.at(-1);
    assert.deepEqual(capturedRequest?.operationId, action);
    assert.equal(typeof capturedRequest?.body, 'string');
    assert.deepEqual(JSON.parse(capturedRequest?.body as string), { expectedVersion: 1 });
  }
  assert.equal(dispatches, 0, 'invalid versions must be rejected before dispatch to the handler');
});

test('config deletion response distinguishes a deleted VALUE from a persisted GROUP DTO', () => {
  const operation = tenantApiOperationById.get('delete_api_v1_tenants_tenantId_configs_recordId_');
  assert.ok(operation);
  const response = tenantApiResponseSchema(operation, 200);
  assert.ok(response);
  assert.equal(response.safeParse({ id: 'cfg-value', deleted: true, requestId: 'req-delete' }).success, true);
  assert.equal(response.safeParse({ id: 'cfg-value', deleted: true, requestId: 'req-delete', version: 2 }).success, false);
  assert.equal(response.safeParse({ id: 'cfg-group', version: 2, state: 'DELETED', secretConfigured: false }).success, true);
});

test('published route rules and move preview scope are explicit in the HTTP DTOs', () => {
  const route = apiComponentSchema('ModuleRoute');
  const routeFields = { id: 'binding-1', version: 2, state: 'ACTIVE', matchedRule: 'TENANT_DEFAULT' };
  assert.equal(route.safeParse(routeFields).success, true);
  assert.equal(route.safeParse({ ...routeFields, matchedRule: 'STALE' }).success, false);
  assert.equal(route.safeParse({ id: 'binding-1', version: 2, state: 'ACTIVE' }).success, true, 'unpublished bindings omit the runtime rule');

  const preview = apiComponentSchema('MovePreview');
  const previewFields = { sourceTenantId: 'source', targetParentId: 'target', movedTenantCount: 3, planHash: 'a'.repeat(64),
    treeVersion: 4, grantExpansion: [], grantLoss: [], configurationChanges: [], administratorChanges: [],
    expiresAt: '2026-11-21T00:05:00.000Z', requestId: 'request-1' };
  assert.equal(preview.safeParse(previewFields).success, true);
  assert.equal(preview.safeParse({ ...previewFields, movedTenantCount: 0 }).success, false);
  assert.equal(preview.safeParse({ ...previewFields, configurationChanges: [{ tenantId: 't', namespace: 'n', key: 'k',
    before: { scope: 'TENANT', sourceTenantId: 'old', secretConfigured: true }, after: { scope: 'TENANT', sourceTenantId: 'new', secretConfigured: true } }] }).success, true);
  assert.equal(preview.safeParse({ ...previewFields, administratorChanges: [{ id: 'a', subjectId: 's', scopeTenantId: 't', actions: ['tenant:manage'], direction: 'EXPANDS', affectedTenantCount: 1, secretRef: 'leak' }] }).success, false);
});

test('tenant directory and audit filter parameters are strict and match the bounded query contract', () => {
  const tenants = tenantApiOperations.find(operation => operation.operationId === 'get_api_v1_tenants')!;
  const tenantQuery = tenantApiParameterSchema(tenants, 'query').schema;
  assert.equal(tenantQuery.safeParse({ search: 'North', localState: 'ACTIVE', provisioningState: 'READY', isolationMode: 'DEDICATED', limit: '20' }).success, true);
  assert.equal(tenantQuery.safeParse({ localState: 'UNKNOWN' }).success, false);
  assert.equal(tenantQuery.safeParse({ search: '   ' }).success, false);
  assert.equal(tenantQuery.safeParse({ unsupported: 'filter' }).success, false);

  const audit = tenantApiOperations.find(operation => operation.operationId === 'get_api_v1_tenants_tenantId_audit')!;
  const auditQuery = tenantApiParameterSchema(audit, 'query').schema;
  assert.equal(auditQuery.safeParse({ action: 'tenant.archived', eventType: 'tenant.archived', from: '2026-11-20T00:00:00.000Z', to: '2026-11-21T00:00:00.000Z' }).success, true);
  assert.equal(auditQuery.safeParse({ from: 'not-a-date' }).success, false);
});

test('strict JSON and conditional schema rules reject partial and secret-bearing DTOs', () => {
  const tenantCreate = tenantApiRequestBodySchema(tenantApiOperationById.get('post_api_v1_tenants')!);
  assert.equal(tenantCreate?.safeParse({ name: 'Alpha', isolationMode: 'SHARED', parentId: null }).success, true);
  assert.equal(tenantCreate?.safeParse({ name: 'Alpha', isolationMode: 'SHARED', parentId: null, extra: true }).success, false);
  assert.equal(tenantCreate?.safeParse({ name: 'Alpha', isolationMode: null, parentId: null }).success, false);
  assert.equal(tenantCreate?.safeParse([{ name: 'Alpha', isolationMode: 'SHARED', parentId: null }]).success, false);

  const configInput = apiComponentSchema('ConfigInput');
  assert.equal(configInput.safeParse({ type: 'GROUP', name: 'group' }).success, true);
  assert.equal(configInput.safeParse({ type: 'VALUE', name: 'value' }).success, false);
  assert.equal(configInput.safeParse({ type: 'VALUE', name: 'value', namespace: 'ui', key: 'theme' }).success, false,
    'the VALUE conditional must require namespace, key, and mode');
  assert.equal(configInput.safeParse({ type: 'VALUE', name: 'value', namespace: 'ui', key: 'theme', mode: 'SET', value: null }).success, true);
  assert.equal(configInput.safeParse({ type: 'VALUE', name: 'secret', namespace: 'auth', key: 'signingKey', mode: 'SET', secretRef: 'opaque-ref' }).success, true);
  assert.equal(configInput.safeParse({ type: 'VALUE', name: 'secret', namespace: 'auth', key: 'signingKey', mode: 'SET', secretRef: 'opaque-ref', value: 'plaintext' }).success, false);
  assert.equal(apiComponentSchema('ConfigInputPatch').safeParse({ expectedVersion: 2, secretRef: 'opaque-ref', value: 'plaintext' }).success, false);
  const presenceOnlyCondition = apiJsonSchema({
    type: 'object',
    properties: { secretRef: { type: 'string' }, value: {} },
    allOf: [{ if: { required: ['secretRef'] }, then: { not: { required: ['value'] } } }],
  });
  assert.equal(presenceOnlyCondition.safeParse({ secretRef: 'opaque-ref' }).success, true);
  assert.equal(presenceOnlyCondition.safeParse({ secretRef: 'opaque-ref', value: 'plaintext' }).success, false,
    'a presence-only condition must inspect the input without rejecting its sibling properties');

  const configView = apiComponentSchema('ConfigNode');
  assert.equal(configView.safeParse({ id: 'cfg-1', version: 1, state: 'ACTIVE' }).success, false, 'secretConfigured must disambiguate the redaction contract');
  assert.equal(configView.safeParse({ id: 'cfg-1', version: 1, state: 'ACTIVE', secretConfigured: false, value: 'plain-value' }).success, true);
  assert.equal(configView.safeParse({ id: 'cfg-1', version: 1, state: 'ACTIVE', secretConfigured: true, value: 'must-not-return' }).success, false);
  assert.equal(configView.safeParse({ id: 'cfg-1', version: 1, state: 'ACTIVE', secretConfigured: true, secretRef: 'must-not-return' }).success, false);
  assert.equal(apiComponentSchema('ResolvedConfig').safeParse({ namespace: 'auth', key: 'token', mode: 'SET', sourceScope: 'TENANT', inheritancePath: ['tenant-1'], configVersion: 1, secretConfigured: true, value: 'must-not-return' }).success, false);
  assert.equal(apiComponentSchema('ResolvedConfig').safeParse({ namespace: 'ui', key: 'theme', mode: 'SET', sourceScope: 'TENANT', inheritancePath: ['tenant-1'], configVersion: 1, secretConfigured: false, value: 'dark' }).success, true);
  assert.equal(apiComponentSchema('ThirdMapping').safeParse({ id: 'mapping-1', version: 1, state: 'ACTIVE', secretConfigured: true, secretRef: 'must-not-return' }).success, false);
});

test('platform module list response is a strict page DTO with request correlation', () => {
  const response = tenantApiResponseSchema(tenantApiOperationById.get('get_api_v1_platform_modules')!, 200);
  assert.equal(response?.safeParse({ items: [{ id: 'module-1', version: 1, state: 'ACTIVE', name: 'Sales', code: 'sales' }], nextCursor: null, requestId: 'req-module' }).success, true);
  assert.equal(response?.safeParse({ items: [{ id: 'module-1', version: 1, state: 'ACTIVE', secretRef: 'must-not-return' }], nextCursor: null, requestId: 'req-module' }).success, false);
});

test('framework-neutral handler passes trusted actor and path separately and validates response DTO', async () => {
  const response = await dispatchTenantApi({ method: 'GET', url: '/api/v1/tenants/tenant-1', headers: {}, actor, requestId: 'req-1' }, async invocation => {
    assert.equal(invocation.actor, actor);
    assert.equal(invocation.operationId, 'get_api_v1_tenants_tenantId_');
    assert.deepEqual(invocation.path, { tenantId: 'tenant-1' });
    return { status: 200, body: { id: 'tenant-1', version: 1, name: 'Alpha', localState: 'INACTIVE', provisioningState: 'PENDING', effectiveActive: false } };
  });
  assert.equal(response.status, 200);
  assert.equal((response.body as { id: string }).id, 'tenant-1');
});

test('framework-neutral handler rejects absolute request URLs before dispatch', async () => {
  let calls = 0;
  const response = await dispatchTenantApi({
    method: 'GET', url: 'https://unexpected-host/api/v1/tenants/tenant-1', headers: {}, actor, requestId: 'req-absolute-url',
  }, async () => {
    calls += 1;
    return { status: 200, body: { id: 'tenant-1', version: 1, name: 'Alpha', localState: 'INACTIVE', provisioningState: 'PENDING', effectiveActive: false } };
  });
  assert.equal(response.status, 422);
  assert.equal((response.body as { code: string }).code, 'INVALID_INPUT');
  assert.equal(calls, 0);
});

test('handler requires JSON Content-Type for request bodies before service invocation', async () => {
  let calls = 0;
  const body = { expectedVersion: 1 };
  const execute = async () => { calls += 1; return { status: 202, body: { id: 'job-1', state: 'PENDING', version: 1, requestId: 'req-content-type' } }; };
  for (const headers of [{ 'Idempotency-Key': 'json-missing' }, { 'Idempotency-Key': 'json-wrong', 'content-type': 'text/plain' }]) {
    const response = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants/tenant-1/archive', headers, body, actor, requestId: 'req-content-type' }, execute);
    assert.equal(response.status, 422);
    assert.equal((response.body as { code: string }).code, 'INVALID_INPUT');
  }
  const accepted = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants/tenant-1/archive',
    headers: { 'Idempotency-Key': 'json-valid', 'Content-Type': 'APPLICATION/JSON; charset=utf-8' }, body, actor, requestId: 'req-content-type' }, execute);
  assert.equal(accepted.status, 202);
  assert.equal(calls, 1);
});

test('handler rejects unknown body fields and confirmation tenant mismatch before service invocation', async () => {
  let calls = 0;
  const execute = async () => { calls += 1; return { status: 202, body: { id: 'job-1', state: 'PENDING', version: 1, requestId: 'req-1' } }; };
  const json = { 'Idempotency-Key': 'idem-1', 'content-type': 'application/json' };
  const unknown = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants', headers: json, body: { name: 'Alpha', isolationMode: 'SHARED', parentId: null, extra: true }, actor, requestId: 'req-1' }, execute);
  assert.equal(unknown.status, 422);
  const mismatch = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants/tenant-a/purge-jobs', headers: { ...json, 'Idempotency-Key': 'idem-2' }, body: { confirmTenantId: 'tenant-b', confirmationId: 'confirm-1', expectedVersion: 2 }, actor, requestId: 'req-2' }, execute);
  assert.equal(mismatch.status, 422);
  const batch = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants', headers: { 'Idempotency-Key': 'idem-batch', 'content-type': 'application/json' }, body: [{ name: 'Alpha', isolationMode: 'SHARED', parentId: null }, { name: '', isolationMode: 'SHARED', parentId: null }], actor, requestId: 'req-batch' }, execute);
  assert.equal(batch.status, 422);
  assert.equal(calls, 0);
});

test('handler requires host-verified identity and preserves the idempotency header', async () => {
  const unauthenticated = await dispatchTenantApi({ method: 'GET', url: '/api/v1/tenants/tenant-1', headers: {}, requestId: 'req-1' }, async () => {
    assert.fail('executor must not run without host identity');
  });
  assert.equal(unauthenticated.status, 401);
  const accepted = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants/tenant-1/archive', headers: { 'Idempotency-Key': 'idem-3', 'content-type': 'application/json' }, body: { expectedVersion: 1 }, actor, requestId: 'req-3' }, async invocation => {
    assert.equal(invocation.headers['Idempotency-Key'], 'idem-3');
    return { status: 202, body: { id: 'job-1', state: 'PENDING', version: 1, requestId: 'req-3' } };
  });
  assert.equal(accepted.status, 202);
  const missingIdempotency = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants/tenant-1/archive', headers: { 'content-type': 'application/json' }, body: { expectedVersion: 1 }, actor, requestId: 'req-4' }, async () => {
    assert.fail('required idempotency header must be validated before execution');
  });
  assert.equal(missingIdempotency.status, 422);
  const invalidPage = await dispatchTenantApi({ method: 'GET', url: '/api/v1/tenants?limit=0', headers: {}, actor, requestId: 'req-5' }, async () => {
    assert.fail('invalid page limit must be rejected before execution');
  });
  assert.equal(invalidPage.status, 422);
});

test('handler maps exceptions to safe errors without copying secret-bearing messages', async () => {
  const secretMarkers=['secret-sentinel-2f8a','password-sentinel-14bc','token-sentinel-91e0'];
  const secretHashes=secretMarkers.map(value=>createHash('sha256').update(value).digest('hex'));
  const response = await dispatchTenantApi({ method: 'GET', url: '/api/v1/tenants/tenant-1', headers: {}, actor, requestId: 'req-safe' }, async () => {
    throw Object.assign(new Error([...secretMarkers,...secretHashes,'SQL=private'].join(' ')), { code: 'UNEXPECTED_DATABASE_FAILURE' });
  });
  assert.equal(response.status, 503);
  assert.deepEqual(response.body, { code: 'SERVICE_UNAVAILABLE', message: '服务暂不可用', requestId: 'req-safe', retryable: false });
  for(const marker of [...secretMarkers,...secretHashes]) assert.equal(JSON.stringify(response.body).includes(marker),false);
  const knownUnavailable = await dispatchTenantApi({ method: 'GET', url: '/api/v1/tenants/tenant-1', headers: {}, actor, requestId: 'req-retryable' }, async () => {
    throw Object.assign(new Error('safe'), { code: 'DATA_CONNECTION_TIMEOUT' });
  });
  assert.equal((knownUnavailable.body as { retryable: boolean }).retryable, true);
});

test('SDK errors retain only the public code and requestId from secret-bearing error responses', async () => {
  const markers=['sdk-secret-a6d1','sdk-password-b835','sdk-token-c912'];
  const hashes=markers.map(value=>createHash('sha256').update(value).digest('hex'));
  const client=new TenantApiClient({send:async()=>({status:503,body:{code:'SERVICE_UNAVAILABLE',
    message:[...markers,...hashes].join(' '),requestId:'sdk-safe-error',retryable:false}})});
  await assert.rejects(client.request({operationId:'get_api_v1_tenants'}),error=>{
    assert.equal((error as {code?:string}).code,'SERVICE_UNAVAILABLE');
    assert.equal((error as {requestId?:string}).requestId,'sdk-safe-error');
    const rendered=JSON.stringify(error);
    for(const marker of [...markers,...hashes]) assert.equal(rendered.includes(marker),false);
    return error instanceof Error && error.message==='SERVICE_UNAVAILABLE';
  });
});

test('HTTP headers reject case-insensitive duplicates before dispatch', async () => {
  let calls = 0;
  const result = await dispatchTenantApi({ method: 'POST', url: '/api/v1/tenants/tenant-1/archive',
    headers: { 'Idempotency-Key': 'first', 'idempotency-key': 'second', 'content-type': 'application/json' }, body: { expectedVersion: 1 }, actor, requestId: 'req-duplicate-header' }, async () => {
    calls += 1;
    return { status: 202, body: { id: 'job-1', state: 'PENDING', version: 1, requestId: 'req-duplicate-header' } };
  });
  assert.equal(result.status, 422);
  assert.equal(calls, 0);
});

test('JSON Schema conversion preserves null-only, unions, RFC3339 offsets and structural uniqueness', () => {
  assert.equal(apiJsonSchema({ type: ['null'] }).safeParse(null).success, true);
  assert.equal(apiJsonSchema({ type: ['null'] }).safeParse('value').success, false);
  assert.equal(apiJsonSchema({ type: 'null' }).safeParse(null).success, true);
  const union = apiJsonSchema({ oneOf: [true, { type: 'string' }] });
  assert.equal(union.safeParse(42).success, true);
  assert.equal(union.safeParse('value').success, false);
  assert.equal(apiJsonSchema({ type: 'string', format: 'date-time' }).safeParse('2026-11-23T11:34:00+01:00').success, true);
  assert.equal(apiJsonSchema({ type: 'array', uniqueItems: true, items: { type: 'object', additionalProperties: true } })
    .safeParse([{ a: 1, b: 2 }, { b: 2, a: 1 }]).success, false);
  assert.equal(apiJsonSchema({ type: 'string', maxLength: 1 }).safeParse('😀').success, true);
});

test('conditional validation follows JSON Schema required semantics', () => {
  const discriminatorRequired = apiJsonSchema({ type: 'object', additionalProperties: false,
    properties: { kind: { type: 'string' }, value: { type: 'string' } }, required: ['value'],
    allOf: [{ if: { properties: { kind: { const: 'secret' } }, required: ['kind'] }, then: { not: { required: ['value'] } } }] });
  assert.equal(discriminatorRequired.safeParse({ value: 'plain' }).success, true);
  assert.equal(discriminatorRequired.safeParse({ kind: 'secret', value: 'hidden' }).success, false);
  const absentMatches = apiJsonSchema({ type: 'object', additionalProperties: false,
    properties: { kind: { type: 'string' }, value: { type: 'string' } }, required: ['value'],
    allOf: [{ if: { properties: { kind: { const: 'secret' } } }, then: { not: { required: ['value'] } } }] });
  assert.equal(absentMatches.safeParse({ value: 'plain' }).success, false, 'an absent property satisfies JSON Schema properties-only if');
});

test('JSON Schema defaults do not make required object properties optional', () => {
  const schema = apiJsonSchema({ type: 'object', additionalProperties: false,
    properties: { token: { type: 'string', default: 'fallback' } }, required: ['token'] });
  assert.equal(schema.safeParse({}).success, false);
  assert.deepEqual(schema.parse({ token: 'provided' }), { token: 'provided' });
});

test('If-Match public schemas accept only the quoted positive version used by handlers', () => {
  const parameters = tenantApiOperations.flatMap(operation => (operation.parameters ?? [])
    .filter(parameter => parameter.name === 'If-Match').map(parameter => [operation.operationId, parameter.schema] as const));
  assert.ok(parameters.length > 0);
  for (const [operationId, schema] of parameters) {
    const validator = apiJsonSchema(schema as Record<string, unknown>);
    assert.equal(validator.safeParse('"1"').success, true, operationId);
    assert.equal(validator.safeParse('1').success, false, operationId);
    assert.equal(validator.safeParse('"0"').success, false, operationId);
    assert.equal(validator.safeParse('"01"').success, false, operationId);
  }
});

test('SDK validates inputs and output through injected transport without handling credentials', async () => {
  let sent: { method: string; url: string; headers: Readonly<Record<string, string>> } | undefined;
  const client = new TenantApiClient({ send: async request => {
    sent = request;
    return { status: 200, body: { id: 'tenant-1', version: 1, name: 'Alpha', localState: 'INACTIVE', provisioningState: 'PENDING', effectiveActive: false } };
  } }, '/gateway');
  const result = await client.request({ operationId: 'get_api_v1_tenants_tenantId_', path: { tenantId: 'tenant-1' }, query: {} });
  assert.equal(result.id, 'tenant-1');
  assert.equal(sent?.method, 'GET');
  assert.equal(sent?.url, '/gateway/api/v1/tenants/tenant-1?limit=20');
  assert.deepEqual(sent?.headers, {});
});

test('SDK hides raw transport exceptions and validates API errors before exposing safe metadata', async () => {
  const cause = new Error('private-secret-value');
  const transportFailure = new TenantApiClient({ send: async () => { throw cause; } });
  await assert.rejects(
    transportFailure.request({ operationId: 'get_api_v1_tenants_tenantId_', path: { tenantId: 'tenant-1' } }),
    error => error instanceof Error && error.message === 'TRANSPORT_ERROR' && !error.message.includes('private-secret-value')
      && 'cause' in error && error.cause === cause,
  );
  const apiFailure = new TenantApiClient({ send: async () => ({ status: 403, body: { code: 'FORBIDDEN', message: 'safe', requestId: 'req-403', retryable: false } }) });
  await assert.rejects(apiFailure.request({ operationId: 'get_api_v1_tenants_tenantId_', path: { tenantId: 'tenant-1' } }), error =>
    error instanceof Error && 'status' in error && error.status === 403 && 'requestId' in error && error.requestId === 'req-403',
  );
});
