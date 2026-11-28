import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import { afterEach, test } from 'node:test';
import { Test } from '@nestjs/testing';
import { Body, Controller, Get, Inject, Post, Req, UseFilters } from '@nestjs/common';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import { assertTrustedContext, TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import type { TrustedTenantContext } from '@ts-foundation/tenant-runtime-node';
import { createTenantApiExecutor, TenantApiExceptionFilter, TenantHostAuthenticationError, TenantNestBootstrapService, TenantNestModule } from '@ts-foundation/tenant-nestjs';
import type { TenantNestOptions, TenantNestRequest } from '@ts-foundation/tenant-nestjs';
import { tenantApiOperations, type TenantApiInvocation } from '@ts-foundation/tenant-contracts';
import { normalizeNestHeaders } from '../../packages/tenant-nestjs/src/header-normalization.js';
import type { TenantApiHandlers } from '@ts-foundation/tenant-nestjs';
import type { TenantNestRuntimeOptions } from '../../packages/tenant-nestjs/src/types.js';

const apps: Array<{ close(): Promise<void> }> = [];
const actor: TenantContext = {
  subjectId: 'subject-real',
  selectedTenantId: 'tenant-real',
  sessionRef: 'session-real',
  identityVersion: 3,
  verifiedAt: '2026-11-20T00:00:00.000Z',
};

test('Nest header adapter rejects repeated header values instead of silently dropping them', () => {
  assert.throws(() => normalizeNestHeaders({ 'if-match':['"1"','"2"'] }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => normalizeNestHeaders({ authorization:'Bearer first, Bearer second' },
    ['authorization','Bearer first','authorization','Bearer second']),
  (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.deepEqual(normalizeNestHeaders({ 'if-match':['"1"'] }),{ 'if-match':'"1"' });
});

test('Nest bootstrap rejects repeated raw credential headers before host verification', async () => {
  let verified = false;
  const service = new TenantNestBootstrapService({ bootstrap: {
    identityVerifier: { async verify() { verified = true; throw new TenantHostAuthenticationError(); } },
    service: { async bootstrapOnce() { throw new Error('bootstrap must not run'); } },
  } } as unknown as TenantNestRuntimeOptions);
  const request: TenantNestRequest = { method:'POST',headers:{ authorization:'Bearer first, Bearer second' },
    rawHeaders:['authorization','Bearer first','authorization','Bearer second'] };
  await assert.rejects(service.bootstrapOnce(request,{ rootName:'Root tenant' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.equal(verified,false);
});

test('Nest rejects repeated raw Authorization headers before host identity verification', async () => {
  let verified = false;
  let dispatched = false;
  const url = await start({
    identityVerifier: { async verify() { verified = true; return await trustedContext(actor); } },
    handlers: handlers(async () => { dispatched = true; return { status: 200, body: {} }; }),
  });
  const address = new URL(url);
  const response = await new Promise<string>((resolve, reject) => {
    const socket = connect(Number(address.port), '127.0.0.1');
    let body = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write('GET /api/v1/tenants HTTP/1.1\r\nHost: 127.0.0.1\r\n'
      + 'Authorization: Bearer first\r\nAuthorization: Bearer second\r\nConnection: close\r\n\r\n'));
    socket.on('data', chunk => { body += chunk; });
    socket.on('end', () => resolve(body));
    socket.on('error', reject);
  });
  assert.match(response,/^HTTP\/1\.1 422 /);
  assert.equal(verified,false);
  assert.equal(dispatched,false);
});

function handlers(execute: (invocation: TenantApiInvocation<TenantContext>) => Promise<{ status: number; body: unknown }>): TenantApiHandlers {
  return Object.fromEntries(tenantApiOperations.map(operation => [operation.operationId, execute])) as unknown as TenantApiHandlers;
}

test('Nest executor requires a handler for every canonical OpenAPI operation ID', () => {
  const complete = handlers(async () => ({ status: 200, body: {} }));
  assert.doesNotThrow(() => createTenantApiExecutor(complete));
  const missingId = tenantApiOperations[0]!.operationId;
  const incomplete = { ...complete } as Record<string, unknown>;
  delete incomplete[missingId];
  assert.throws(() => createTenantApiExecutor(incomplete as unknown as TenantApiHandlers), new RegExp(`Missing API handler: ${missingId}`));
  const inherited = { ...complete } as Record<string, unknown>;
  const inheritedHandler = inherited[missingId];
  delete inherited[missingId];
  Object.setPrototypeOf(inherited, { [missingId]: inheritedHandler });
  assert.throws(() => createTenantApiExecutor(inherited as unknown as TenantApiHandlers), new RegExp(`Missing API handler: ${missingId}`));
});

async function trustedContext(identity: TenantContext): Promise<TrustedTenantContext> {
  const factory = new TenantContextFactory(
    { async verify() { return identity; } },
    { async assertCanSelect(_verified, tenantId) { assert.equal(tenantId, identity.selectedTenantId); } },
  );
  return factory.create('host-verified-credential', identity.selectedTenantId);
}

async function start(options: TenantNestOptions, logs?: string[]) {
  const module = await Test.createTestingModule({ imports: [TenantNestModule.register(options)] }).compile();
  const app = module.createNestApplication();
  if (logs) app.useLogger({
    log: (...values: unknown[]) => logs.push(values.join(' ')),
    error: (...values: unknown[]) => logs.push(values.join(' ')),
    warn: (...values: unknown[]) => logs.push(values.join(' ')),
    debug: (...values: unknown[]) => logs.push(values.join(' ')),
    verbose: (...values: unknown[]) => logs.push(values.join(' ')),
  } as never);
  await app.listen(0);
  apps.push(app);
  return app.getUrl();
}

async function startFastify(options: TenantNestOptions) {
  const module = await Test.createTestingModule({ imports: [TenantNestModule.register(options)] }).compile();
  const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.listen(0, '127.0.0.1');
  apps.push(app);
  return app.getUrl();
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
});

test('Nest adapter re-verifies host identity per request and ignores spoofed tenant/admin fields', async () => {
  let verifications = 0;
  const seen: TenantApiInvocation<TenantContext>[] = [];
  const firstActor = await trustedContext(actor);
  const secondActor = await trustedContext({ ...actor, subjectId: 'subject-rotated', identityVersion: 4 });
  const url = await start({
    identityVerifier: {
      async verify(request: TenantNestRequest) {
        verifications += 1;
        assert.equal(request.headers['x-tenant-id'], 'tenant-forged');
        assert.equal(request.headers['x-admin'], 'true');
        return verifications === 1 ? firstActor : secondActor;
      },
    },
    handlers: handlers(async invocation => {
      assertTrustedContext(invocation.actor);
      seen.push(invocation);
      return { status: 200, body: { items: [], nextCursor: null, requestId: invocation.requestId } };
    }),
  });

  const first = await fetch(`${url}/api/v1/tenants?limit=10`, { headers: { 'x-request-id': 'req-1', 'x-tenant-id': 'tenant-forged', 'x-admin': 'true' } });
  const second = await fetch(`${url}/api/v1/tenants`, { headers: { 'x-request-id': 'req-2', 'x-tenant-id': 'tenant-forged', 'x-admin': 'true' } });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(verifications, 2);
  assert.deepEqual(seen.map(call => call.actor.subjectId), ['subject-real', 'subject-rotated']);
  assert.deepEqual(seen.map(call => call.requestId), ['req-1', 'req-2']);
  assert.equal(seen[0]?.actor, firstActor);
  assert.equal(seen[0]?.operationId, 'get_api_v1_tenants');
});

test('Nest catch-all route dispatches canonical API paths on the Fastify adapter', async () => {
  const trustedActor = await trustedContext(actor);
  const seen: TenantApiInvocation<TenantContext>[] = [];
  const url = await startFastify({
    identityVerifier: { async verify() { return trustedActor; } },
    handlers: handlers(async invocation => {
      seen.push(invocation);
      return { status: 200, body: { items: [], nextCursor: null, requestId: invocation.requestId } };
    }),
  });
  const response = await fetch(`${url}/api/v1/tenants?limit=10`, { headers: { 'x-request-id': 'fastify-nest-req' } });

  assert.equal(response.status, 200);
  assert.equal((await response.json() as Record<string, unknown>).requestId, 'fastify-nest-req');
  assert.equal(seen[0]?.operationId, 'get_api_v1_tenants');
  assert.equal(seen[0]?.actor, trustedActor);
});

test('Nest adapter accepts a trusted platform context with no selected tenant', async () => {
  const platformActor = await new TenantContextFactory(
    { async verify() { return { ...actor, selectedTenantId: null }; } },
    { async assertCanSelect() { assert.fail('platform context must not select a tenant'); } },
  ).create('host-verified-platform-credential', null);
  let dispatches = 0;
  const url = await start({
    identityVerifier: { async verify() { return platformActor; } },
    handlers: handlers(async invocation => {
      dispatches++;
      assert.equal(invocation.actor.selectedTenantId, null);
      return { status: 200, body: { items: [], nextCursor: null, requestId: invocation.requestId } };
    }),
  });
  const response = await fetch(`${url}/api/v1/tenants`, { headers: { 'x-request-id': 'platform-context-request' } });
  assert.equal(response.status, 200);
  assert.equal(dispatches, 1);
});

test('Nest adapter maps rejected host credentials to a request-correlated safe 401', async () => {
  const url = await start({
    identityVerifier: { async verify() { throw new TenantHostAuthenticationError(); } },
    handlers: handlers(async () => { throw new Error('must not execute'); }),
  });
  const response = await fetch(`${url}/api/v1/tenants`, { headers: { 'x-request-id': 'req-auth' } });
  const body = await response.json() as Record<string, unknown>;

  assert.equal(response.status, 401);
  assert.equal(body.code, 'UNAUTHENTICATED');
  assert.equal(body.requestId, 'req-auth');
  assert.equal(JSON.stringify(body).includes('private'), false);
});

test('Nest adapter rejects a structurally valid but untrusted context before dispatch', async () => {
  let dispatches=0;
  const url = await start({
    identityVerifier: { async verify() { return actor as TrustedTenantContext; } },
    handlers: handlers(async () => { dispatches++; return {status:200,body:{}}; }),
  });
  const response = await fetch(`${url}/api/v1/tenants`, { headers: { 'x-request-id': 'req-untrusted' } });
  const body = await response.json() as Record<string, unknown>;

  assert.equal(response.status, 401);
  assert.equal(body.code, 'UNTRUSTED_CONTEXT');
  assert.equal(body.requestId, 'req-untrusted');
  assert.equal(dispatches,0);
});

test('Nest adapter maps identity infrastructure faults to a safe 503 instead of 401', async () => {
  const markers = ['nest-secret-4b83', 'nest-password-6da1', 'nest-token-0f92'];
  const hashes = markers.map(value => createHash('sha256').update(value).digest('hex'));
  const url = await start({
    identityVerifier: { async verify() { throw new Error(['database=private', 'stack=private', ...markers, ...hashes].join(' ')); } },
    handlers: handlers(async () => ({ status: 200, body: {} })),
  });
  const response = await fetch(`${url}/api/v1/tenants`, { headers: { 'x-request-id': 'req-auth-down' } });
  const body = await response.json() as Record<string, unknown>;

  assert.equal(response.status, 503);
  assert.equal(body.code, 'SERVICE_UNAVAILABLE');
  assert.equal(body.requestId, 'req-auth-down');
  for (const marker of ['private', ...markers, ...hashes]) assert.equal(JSON.stringify(body).includes(marker), false);
});

test('Nest example logs and identity error responses do not expose secret values or their hashes', async () => {
  const markers = ['nest-log-secret-15ab', 'nest-log-password-338c', 'nest-log-token-a5e4'];
  const hashes = markers.map(value => createHash('sha256').update(value).digest('hex'));
  const logs: string[] = [];
  const url = await start({
    identityVerifier: { async verify(request: TenantNestRequest) {
      assert.equal(request.headers.authorization, 'Bearer nest-log-token-a5e4');
      throw new Error(['database=private', 'stack=private', ...markers, ...hashes].join(' '));
    } },
    handlers: handlers(async () => ({ status: 200, body: {} })),
  }, logs);
  const response = await fetch(`${url}/api/v1/tenants`, {
    headers: { 'x-request-id': 'nest-log-secret', authorization: 'Bearer nest-log-token-a5e4' },
  });
  const body = await response.text();

  assert.equal(response.status, 503);
  for (const value of ['private', ...markers, ...hashes]) {
    assert.equal(body.includes(value), false);
    assert.equal(logs.join('\n').includes(value), false);
  }
});

test('Nest adapter preserves the retryable signal of RETRYABLE_CONFLICT without exposing the error', async () => {
  const trustedActor = await trustedContext(actor);
  const url = await start({
    identityVerifier: { async verify() { return trustedActor; } },
    handlers: handlers(async () => { throw new TenantError('RETRYABLE_CONFLICT'); }),
  });
  const response = await fetch(`${url}/api/v1/tenants`, { headers: { 'x-request-id': 'req-retryable' } });
  const body = await response.json() as Record<string, unknown>;

  assert.equal(response.status, 409);
  assert.equal(body.code, 'RETRYABLE_CONFLICT');
  assert.equal(body.retryable, true);
  assert.equal(body.requestId, 'req-retryable');
  assert.equal(JSON.stringify(body).includes('TenantError'), false);
});

test('Nest exception mapping covers every Core error code with a stable status, request ID, and safe body', async () => {
  const cases = [
    ['INVALID_INPUT', 422, false],
    ['NOT_FOUND', 404, false],
    ['FORBIDDEN', 403, false],
    ['CONFLICT', 409, false],
    ['VERSION_CONFLICT', 409, false],
    ['RETRYABLE_CONFLICT', 409, true],
    ['ROUTE_NOT_CONFIGURED', 409, false],
    ['UNKNOWN_EFFECT', 409, false],
    ['DATA_CONNECTION_TIMEOUT', 503, true],
    ['INVALID_PARENT_STATE', 409, false],
    ['INVALID_TREE', 409, false],
    ['MAX_DEPTH', 409, false],
    ['MOVE_LIMIT_EXCEEDED', 409, false],
    ['TREE_LIMIT_EXCEEDED', 409, false],
    ['TRANSACTION_CLOSED', 409, false],
    ['IDEMPOTENCY_CONFLICT', 409, false],
    ['LEASE_LOST', 409, false],
    ['INVALID_LEASE', 409, false],
    ['UNAUTHENTICATED', 401, false],
    ['ALREADY_INITIALIZED', 409, false],
    ['LAST_PLATFORM_OWNER', 409, false],
    ['UNTRUSTED_CONTEXT', 401, false],
    ['MISSING_CONTEXT', 401, false],
    ['SECURITY_PENDING', 409, false],
    ['TENANT_FROZEN', 409, false],
  ] as const;
  let index = 0;
  const trustedActor = await trustedContext(actor);
  const url = await start({
    identityVerifier: { async verify() { return trustedActor; } },
    handlers: handlers(async () => {
      const current = cases[index++];
      if (!current) throw new Error('Unexpected handler invocation');
      const error = new TenantError(current[0]);
      error.message = 'database=private stack=private credential=private';
      throw error;
    }),
  });

  for (const [code, status, retryable] of cases) {
    const requestId = `req-error-${code}`;
    const response = await fetch(`${url}/api/v1/tenants`, { headers: { 'x-request-id': requestId } });
    const body = await response.json() as Record<string, unknown>;
    assert.equal(response.status, status, code);
    assert.equal(body.code, code, code);
    assert.equal(body.requestId, requestId, code);
    assert.equal(body.retryable, retryable, code);
    assert.equal(Object.keys(body).sort().join(','), 'code,message,requestId,retryable', code);
    assert.equal(JSON.stringify(body).includes('private'), false, code);
    assert.equal(JSON.stringify(body).includes('TenantError'), false, code);
  }
  assert.equal(index, cases.length);
});

test('Nest exception mapping turns an unknown handler failure into a safe non-retryable 503', async () => {
  const trustedActor = await trustedContext(actor);
  const url = await start({
    identityVerifier: { async verify() { return trustedActor; } },
    handlers: handlers(async () => { throw new Error('SQL=private stack=private credential=private'); }),
  });
  const response = await fetch(`${url}/api/v1/tenants`, { headers: { 'x-request-id': 'req-unknown-handler' } });
  const body = await response.json() as Record<string, unknown>;

  assert.equal(response.status, 503);
  assert.equal(body.code, 'SERVICE_UNAVAILABLE');
  assert.equal(body.requestId, 'req-unknown-handler');
  assert.equal(body.retryable, false);
  assert.equal(Object.keys(body).sort().join(','), 'code,message,requestId,retryable');
  assert.equal(JSON.stringify(body).includes('private'), false);
});

test('Nest module fails closed when host identity or executor integration is missing', async () => {
  assert.throws(() => TenantNestModule.register({ identityVerifier: undefined as never, handlers: handlers(async () => ({ status: 200, body: {} })) }));
  const trustedActor = await trustedContext(actor);
  assert.throws(() => TenantNestModule.register({ identityVerifier: { verify: async () => trustedActor }, handlers: undefined as never }));
  assert.throws(() => createTenantApiExecutor({} as TenantApiHandlers));
});

@Controller('_host')
@UseFilters(TenantApiExceptionFilter)
class HostBootstrapTestController {
  constructor(private readonly bootstrap: TenantNestBootstrapService) {}

  bootstrapOnce(request: TenantNestRequest, body: unknown) {
    return this.bootstrap.bootstrapOnce(request, body);
  }
}
const hostController = HostBootstrapTestController.prototype;
const bootstrapDescriptor = Object.getOwnPropertyDescriptor(hostController, 'bootstrapOnce')!;
Controller('_host')(HostBootstrapTestController);
Post('bootstrap')(hostController, 'bootstrapOnce', bootstrapDescriptor);
Req()(hostController, 'bootstrapOnce', 0);
Body()(hostController, 'bootstrapOnce', 1);
Inject(TenantNestBootstrapService)(HostBootstrapTestController, undefined, 0);

@Controller('_unrelated-host')
class UnrelatedHostFailureController {
  fail() {
    throw new Error('host failure');
  }
}
const unrelatedHostController = UnrelatedHostFailureController.prototype;
const failDescriptor = Object.getOwnPropertyDescriptor(unrelatedHostController, 'fail')!;
Get('failure')(unrelatedHostController, 'fail', failDescriptor);

test('Nest tenant module leaves unrelated host controller exceptions to Nest default handling', async () => {
  const trustedActor = await trustedContext(actor);
  const module = await Test.createTestingModule({
    imports: [TenantNestModule.register({
      identityVerifier: { async verify() { return trustedActor; } },
      handlers: handlers(async () => ({ status: 200, body: {} })),
    })],
    controllers: [UnrelatedHostFailureController],
  }).compile();
  const app = module.createNestApplication();
  await app.listen(0);
  apps.push(app);
  const response = await fetch(`${await app.getUrl()}/_unrelated-host/failure`);
  const body = await response.json() as Record<string, unknown>;

  assert.equal(response.status, 500);
  assert.equal(body.statusCode, 500);
  assert.equal(body.message, 'Internal server error');
  assert.equal(body.code, undefined);
  assert.equal(body.requestId, undefined);
});

test('Nest bootstrap is opt-in, re-verifies a host-only identity and rejects uncontracted body fields', async () => {
  const defaultRegistration = TenantNestModule.register({
    identityVerifier: { async verify() { return await trustedContext(actor); } },
    handlers: handlers(async () => ({ status: 501, body: {} })),
  });
  assert.equal(defaultRegistration.providers?.includes(TenantNestBootstrapService), false);
  assert.equal(defaultRegistration.exports?.includes(TenantNestBootstrapService), false);

  let verifications = 0;
  const url = await (async () => {
    const module = await Test.createTestingModule({
      imports: [TenantNestModule.register({
        identityVerifier: { async verify() { return await trustedContext(actor); } },
        handlers: handlers(async () => ({ status: 501, body: {} })),
        bootstrap: {
          identityVerifier: {
            async verify(request) {
              verifications += 1;
              const identity = { subjectId: 'bootstrap-authority', sessionRef: 'host-owned-proof', identityVersion: 1, verifiedAt: actor.verifiedAt };
              if (request.headers.authorization === 'Host bootstrap proof') return { ...identity, displayName:'Bootstrap operator' };
              if (request.headers.authorization === 'Host bootstrap invalid identity proof') return { ...identity, identityVersion:0 };
              throw new TenantHostAuthenticationError();
            },
          },
          service: { async bootstrapOnce(identity, rootName) {
            assert.equal(identity.subjectId, 'bootstrap-authority');
            assert.equal(rootName, 'Root tenant');
            return { id: 'root-id', parentId: null, name: rootName, localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED', version: 1 };
          } },
        },
      })],
      controllers: [HostBootstrapTestController],
    }).compile();
    const app = module.createNestApplication();
    await app.listen(0);
    apps.push(app);
    return app.getUrl();
  })();

  const unauthenticated = await fetch(`${url}/_host/bootstrap`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rootName: 'Root tenant' }),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal(verifications, 1);

  const invalid = await fetch(`${url}/_host/bootstrap`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Host bootstrap proof' },
    body: JSON.stringify({ rootName: 'Root tenant', subjectId: 'forged-subject' }),
  });
  assert.equal(invalid.status, 422);
  assert.equal(verifications, 1);

  const untrustedIdentity = await fetch(`${url}/_host/bootstrap`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Host bootstrap invalid identity proof' },
    body: JSON.stringify({ rootName: 'Root tenant' }),
  });
  assert.equal(untrustedIdentity.status, 401);
  assert.equal(verifications, 2);

  const initialized = await fetch(`${url}/_host/bootstrap`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Host bootstrap proof' },
    body: JSON.stringify({ rootName: '  Root tenant  ' }),
  });
  assert.equal(initialized.status, 201);
  assert.equal(verifications, 3);
  const body = await initialized.json();
  assert.deepEqual(body, {
    id: 'root-id', parentId: null, name: 'Root tenant', localState: 'INACTIVE',
    provisioningState: 'PENDING', isolationMode: 'SHARED', version: 1,
  });
  assert.equal(JSON.stringify(body).includes('Host bootstrap proof'), false);
});
