import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import Fastify from 'fastify';
import { dispatchTenantApi, tenantApiOperations } from '@ts-foundation/tenant-contracts';
import type { TenantApiInvocation } from '@ts-foundation/tenant-contracts';
import type { TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import { assertTrustedContext, TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import type { TrustedTenantContext } from '@ts-foundation/tenant-runtime-node';
import { createTenantFastifyExecutor, TenantFastifyAuthenticationError } from '@ts-foundation/tenant-fastify';
import type { TenantFastifyHandlers, TenantFastifyOptions, TenantFastifyRequest } from '@ts-foundation/tenant-fastify';
import { registerTenantApi } from '../../examples/fastify/tenant-api.js';

const apps: Array<{ close(): Promise<void> }> = [];
const identity: TenantContext = {
  subjectId: 'subject-fastify',
  selectedTenantId: 'tenant-fastify',
  sessionRef: 'session-fastify',
  identityVersion: 7,
  verifiedAt: '2026-11-21T00:00:00.000Z',
};

async function trustedContext(): Promise<TrustedTenantContext> {
  const factory = new TenantContextFactory(
    { async verify() { return identity; } },
    { async assertCanSelect(_verified, tenantId) { assert.equal(tenantId, identity.selectedTenantId); } },
  );
  return factory.create('verified-host-credential', identity.selectedTenantId);
}

function handlers(execute: (invocation: TenantApiInvocation<TenantContext>) => Promise<{ status: number; body: unknown }>): TenantFastifyHandlers {
  return Object.fromEntries(tenantApiOperations.map(operation => [operation.operationId, execute])) as unknown as TenantFastifyHandlers;
}

async function start(options: TenantFastifyOptions, logs?: string[]) {
  const app = logs
    ? Fastify({ logger: { level: 'trace', stream: { write(line: string) { logs.push(line); return true; } } } })
    : Fastify();
  app.get('/host-health', async () => ({ ok: true }));
  registerTenantApi(app, options);
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
});

test('Fastify plugin preserves the shared dispatcher contract and trusted actor', async () => {
  const actor = await trustedContext();
  const calls: TenantApiInvocation<TenantContext>[] = [];
  const handlersMap = handlers(async invocation => {
    assertTrustedContext(invocation.actor);
    calls.push(invocation);
    return { status: 200, body: { items: [], nextCursor: null, requestId: invocation.requestId } };
  });
  const request = {
    method: 'GET', url: '/api/v1/tenants?limit=10', headers: { 'x-request-id': 'fastify-req-1' }, actor, requestId: 'fastify-req-1',
  };
  const expected = await dispatchTenantApi(request, createTenantFastifyExecutor(handlersMap));
  calls.length = 0;
  const app = await start({ identityVerifier: { async verify(input: TenantFastifyRequest) { assert.equal(input.method, 'GET'); return actor; } }, handlers: handlersMap });
  const response = await app.inject({ method: 'GET', url: request.url, headers: request.headers });
  const hostRoute = await app.inject({ method: 'GET', url: '/host-health' });

  assert.equal(response.statusCode, expected.status);
  assert.deepEqual(response.json(), expected.body);
  assert.equal(hostRoute.statusCode, 200);
  assert.deepEqual(hostRoute.json(), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.actor, actor);
  assert.equal(calls[0]?.requestId, 'fastify-req-1');
});

test('Fastify plugin rejects structurally valid but untrusted contexts before dispatch', async () => {
  let dispatched = false;
  const app = await start({
    identityVerifier: { async verify() { return identity as TrustedTenantContext; } },
    handlers: handlers(async () => { dispatched = true; return { status: 200, body: {} }; }),
  });
  const response = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { 'x-request-id': 'fastify-forged' } });
  const body = response.json() as Record<string, unknown>;

  assert.equal(response.statusCode, 401);
  assert.equal(body.code, 'UNTRUSTED_CONTEXT');
  assert.equal(body.requestId, 'fastify-forged');
  assert.equal(dispatched, false);
});

test('Fastify combines repeated Cookie headers using the Node cookie separator', async () => {
  let observedCookie: string | undefined;
  const app = await start({
    identityVerifier: { async verify(request) {
      const cookie = request.headers.cookie;
      observedCookie = typeof cookie === 'string' ? cookie : cookie?.join('; ');
      return trustedContext();
    } },
    handlers: handlers(async invocation => ({
      status: 200,
      body: { items: [], nextCursor: null, requestId: invocation.requestId },
    })),
  });
  await app.listen({port:0,host:'127.0.0.1'});
  const address=app.server.address();
  if (!address || typeof address === 'string') assert.fail('Fastify server must expose its TCP listener');
  const rawResponse=await new Promise<string>((resolve,reject)=>{
    const socket=connect(address.port,'127.0.0.1');
    let response="";
    socket.setEncoding('utf8');
    socket.on('connect',()=>socket.write('GET /api/v1/tenants HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: a=1\r\nCookie: b=2\r\nConnection: close\r\n\r\n'));
    socket.on('data',chunk=>{response+=chunk;});
    socket.on('end',()=>resolve(response));
    socket.on('error',reject);
  });

  assert.match(rawResponse,/^HTTP\/1\.1 200 /);
  assert.equal(observedCookie, 'a=1; b=2');
});

test('Fastify rejects repeated headers before identity verification or dispatch', async () => {
  let verified = false;
  let dispatched = false;
  const app = await start({
    identityVerifier: { async verify() { verified = true; return trustedContext(); } },
    handlers: handlers(async () => { dispatched = true; return { status: 200, body: {} }; }),
  });
  await app.listen({port:0,host:'127.0.0.1'});
  const address=app.server.address();
  if (!address || typeof address === 'string') assert.fail('Fastify server must expose its TCP listener');
  const rawResponse=await new Promise<string>((resolve,reject)=>{
    const socket=connect(address.port,'127.0.0.1');
    let response="";
    socket.setEncoding('utf8');
    socket.on('connect',()=>socket.write('GET /api/v1/tenants HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Request-ID: duplicate-a\r\nX-Request-ID: duplicate-b\r\nConnection: close\r\n\r\n'));
    socket.on('data',chunk=>{response+=chunk;});
    socket.on('end',()=>resolve(response));
    socket.on('error',reject);
  });

  assert.match(rawResponse,/^HTTP\/1\.1 422 /);
  assert.ok(rawResponse.includes('"code":"INVALID_INPUT"'));
  assert.equal(verified, false);
  assert.equal(dispatched, false);
});

test('Fastify plugin separates credential rejection from host identity failures', async () => {
  const markers = ['fastify-secret-320c', 'fastify-password-8a41', 'fastify-token-593d'];
  const hashes = markers.map(value => createHash('sha256').update(value).digest('hex'));
  const denied = await start({
    identityVerifier: { async verify() { throw new TenantFastifyAuthenticationError(); } },
    handlers: handlers(async () => ({ status: 200, body: {} })),
  });
  const unavailable = await start({
    identityVerifier: { async verify() { throw new Error(['database=private', 'stack=private', ...markers, ...hashes].join(' ')); } },
    handlers: handlers(async () => ({ status: 200, body: {} })),
  });
  const rejected = await denied.inject({ method: 'GET', url: '/api/v1/tenants', headers: { 'x-request-id': 'fastify-denied' } });
  const failed = await unavailable.inject({ method: 'GET', url: '/api/v1/tenants', headers: { 'x-request-id': 'fastify-down' } });

  assert.equal(rejected.statusCode, 401);
  assert.equal((rejected.json() as Record<string, unknown>).code, 'UNAUTHENTICATED');
  assert.equal((rejected.json() as Record<string, unknown>).requestId, 'fastify-denied');
  assert.equal(failed.statusCode, 503);
  assert.equal((failed.json() as Record<string, unknown>).code, 'SERVICE_UNAVAILABLE');
  assert.equal((failed.json() as Record<string, unknown>).requestId, 'fastify-down');
  for (const marker of ['private', ...markers, ...hashes]) assert.equal(failed.body.includes(marker), false);
});

test('Fastify maps unknown handler exceptions to a safe non-retryable 503', async () => {
  const markers = ['fastify-handler-secret-1a2b', 'fastify-handler-password-3c4d', 'fastify-handler-token-5e6f'];
  const hashes = markers.map(value => createHash('sha256').update(value).digest('hex'));
  const app = await start({
    identityVerifier: { async verify() { return trustedContext(); } },
    handlers: handlers(async () => { throw new Error(['SQL=private stack=private', ...markers, ...hashes].join(' ')); }),
  });
  const response = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { 'x-request-id': 'fastify-unknown-handler' } });
  const body = response.json() as Record<string, unknown>;
  assert.equal(response.statusCode, 503);
  assert.equal(body.code, 'SERVICE_UNAVAILABLE');
  assert.equal(body.requestId, 'fastify-unknown-handler');
  assert.equal(body.retryable, false);
  for (const marker of ['private', ...markers, ...hashes]) assert.equal(JSON.stringify(body).includes(marker), false);
});

test('Fastify maps every Core error code to the same stable and safe contract as Nest', async () => {
  const cases = [
    ['INVALID_INPUT', 422, false], ['NOT_FOUND', 404, false], ['FORBIDDEN', 403, false],
    ['CONFLICT', 409, false], ['VERSION_CONFLICT', 409, false], ['RETRYABLE_CONFLICT', 409, true],
    ['ROUTE_NOT_CONFIGURED', 409, false], ['UNKNOWN_EFFECT', 409, false], ['DATA_CONNECTION_TIMEOUT', 503, true],
    ['INVALID_PARENT_STATE', 409, false], ['INVALID_TREE', 409, false], ['MAX_DEPTH', 409, false],
    ['MOVE_LIMIT_EXCEEDED', 409, false], ['TREE_LIMIT_EXCEEDED', 409, false], ['TRANSACTION_CLOSED', 409, false],
    ['IDEMPOTENCY_CONFLICT', 409, false], ['LEASE_LOST', 409, false], ['INVALID_LEASE', 409, false],
    ['UNAUTHENTICATED', 401, false], ['ALREADY_INITIALIZED', 409, false], ['LAST_PLATFORM_OWNER', 409, false],
    ['UNTRUSTED_CONTEXT', 401, false], ['MISSING_CONTEXT', 401, false], ['SECURITY_PENDING', 409, false],
    ['TENANT_FROZEN', 409, false],
  ] as const;
  let index = 0;
  const app = await start({
    identityVerifier: { async verify() { return trustedContext(); } },
    handlers: handlers(async () => {
      const current = cases[index++];
      if (!current) throw new Error('Unexpected handler invocation');
      const error = new TenantError(current[0]);
      error.message = 'database=private stack=private credential=private';
      throw error;
    }),
  });

  for (const [code, status, retryable] of cases) {
    const requestId = `fastify-error-${code}`;
    const response = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { 'x-request-id': requestId } });
    const body = response.json() as Record<string, unknown>;
    assert.equal(response.statusCode, status, code);
    assert.equal(body.code, code, code);
    assert.equal(body.requestId, requestId, code);
    assert.equal(body.retryable, retryable, code);
    assert.equal(Object.keys(body).sort().join(','), 'code,message,requestId,retryable', code);
    assert.equal(JSON.stringify(body).includes('private'), false, code);
    assert.equal(JSON.stringify(body).includes('TenantError'), false, code);
  }
  assert.equal(index, cases.length);
});

test('Fastify example logs and identity error responses do not expose secret values or their hashes', async () => {
  const markers = ['fastify-log-secret-2c31', 'fastify-log-password-46b0', 'fastify-log-token-a891'];
  const hashes = markers.map(value => createHash('sha256').update(value).digest('hex'));
  const logs: string[] = [];
  const app = await start({
    identityVerifier: { async verify(input: TenantFastifyRequest) {
      const authorization = input.headers.authorization;
      assert.match(typeof authorization === 'string' ? authorization : authorization?.join(',') ?? '', /Bearer fastify-log-token-a891/);
      throw new Error(['database=private', ...markers, ...hashes].join(' '));
    } },
    handlers: handlers(async () => ({ status: 200, body: {} })),
  }, logs);
  const response = await app.inject({ method: 'GET', url: '/api/v1/tenants',
    headers: { 'x-request-id': 'fastify-log-secret', authorization: 'Bearer fastify-log-token-a891' } });

  assert.equal(response.statusCode, 503);
  for (const value of ['private', ...markers, ...hashes]) {
    assert.equal(response.body.includes(value), false);
    assert.equal(logs.join('\n').includes(value), false);
  }
});
