import 'reflect-metadata';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Body, Controller, Inject, Post, Req, UseFilters } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TenantContext } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { tenantApiOperations, type TenantApiHandlerMap } from '@ts-foundation/tenant-contracts';
import { TenantApiExceptionFilter, TenantHostAuthenticationError, TenantNestBootstrapService, TenantNestModule } from '@ts-foundation/tenant-nestjs';
import type { TenantApiHandlers, TenantNestRequest } from '@ts-foundation/tenant-nestjs';
import { createTenantRegistryApiHandlers, PgSessionIdentityAdapter, PgTenantBootstrapService, PgTenantRegistryService } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
const apps: Array<{ close(): Promise<void> }> = [];
after(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  await fixture.close();
});

class PgHostBootstrapController {
  constructor(private readonly bootstrap: TenantNestBootstrapService) {}

  initialize(request: TenantNestRequest, body: unknown) {
    return this.bootstrap.bootstrapOnce(request, body);
  }
}
// 用Nest正式decorator factory注册元数据，避免当前tsx Node test loader对参数装饰器配置的限制。
const hostController = PgHostBootstrapController.prototype;
const initializeDescriptor = Object.getOwnPropertyDescriptor(hostController, 'initialize')!;
Controller('_host')(PgHostBootstrapController);
UseFilters(TenantApiExceptionFilter)(PgHostBootstrapController);
Post('bootstrap')(hostController, 'initialize', initializeDescriptor);
Req()(hostController, 'initialize', 0);
Body()(hostController, 'initialize', 1);
Inject(TenantNestBootstrapService)(PgHostBootstrapController, undefined, 0);

test('real PostgreSQL tenant reads pass through the Nest adapter and recheck host identity and admin scope', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `nest-pg-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['*']::text[],false,'ACTIVE',1)`, [`nest-pg-admin-${suffix}`, subjectId]);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, 'platform');
  const service = new PgTenantRegistryService(fixture.pool, { clock: { now: () => new Date().toISOString() } });
  const tenant = await service.createTenant(actor, { name: `nest-pg-tenant-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const registryHandlers = createTenantRegistryApiHandlers(service);
  const fallback = async () => ({ status: 501, body: { code: 'TEST_OPERATION_NOT_CONFIGURED' } });
  const handlers = Object.fromEntries(tenantApiOperations.map(operation => [
    operation.operationId,
    operation.operationId in registryHandlers
      ? registryHandlers[operation.operationId as keyof typeof registryHandlers]
      : fallback,
  ])) as unknown as TenantApiHandlerMap<TenantContext> as TenantApiHandlers;
  const module = await Test.createTestingModule({ imports: [TenantNestModule.register({
    identityVerifier: {
      async verify(request: TenantNestRequest) {
        const header = request.headers.authorization;
        if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new TenantHostAuthenticationError();
        return new TenantContextFactory(identity, { async assertCanSelect() {} }).create(header.slice(7), 'platform');
      },
    },
    handlers,
  })] }).compile();
  const app = module.createNestApplication();
  await app.listen(0);
  apps.push(app);
  const url = await app.getUrl();

  const response = await fetch(`${url}/api/v1/tenants?search=${encodeURIComponent(tenant.name)}`, {
    headers: { authorization: `Bearer ${credential}`, 'x-request-id': `nest-pg-request-${suffix}` },
  });
  const body = await response.json() as { items: readonly Record<string, unknown>[]; requestId: string };
  assert.equal(response.status, 200);
  assert.equal(body.requestId, `nest-pg-request-${suffix}`);
  assert.deepEqual(body.items.map(item => item.id), [tenant.id]);
  assert.equal(body.items[0]?.effectiveActive, false);

  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [subjectId]);
  const denied = await fetch(`${url}/api/v1/tenants/${encodeURIComponent(tenant.id)}`, {
    headers: { authorization: `Bearer ${credential}`, 'x-request-id': `nest-pg-revoked-${suffix}` },
  });
  assert.equal(denied.status, 403);
});

test('host-defined Nest bootstrap route initializes once through real PostgreSQL and rejects replay atomically', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `nest-bootstrap-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  const credential = await identity.issueSession(subjectId, 60_000);
  const handlers = Object.fromEntries(tenantApiOperations.map(operation => [
    operation.operationId,
    async () => ({ status: 501, body: { code: 'TEST_OPERATION_NOT_CONFIGURED' } }),
  ])) as unknown as TenantApiHandlerMap<TenantContext> as TenantApiHandlers;
  const module = await Test.createTestingModule({
    imports: [TenantNestModule.register({
      identityVerifier: {
        async verify(request: TenantNestRequest) {
          const header = request.headers.authorization;
          if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new TenantHostAuthenticationError();
          return new TenantContextFactory(identity, { async assertCanSelect() {} }).create(header.slice(7), 'platform');
        },
      },
      handlers,
      bootstrap: {
        identityVerifier: {
          async verify(request: TenantNestRequest) {
            const header = request.headers.authorization;
            if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new TenantHostAuthenticationError();
            return identity.verify(header.slice(7));
          },
        },
        service: new PgTenantBootstrapService(fixture.pool),
      },
    })],
    controllers: [PgHostBootstrapController],
  }).compile();
  const app = module.createNestApplication();
  await app.listen(0);
  apps.push(app);
  const url = await app.getUrl();

  const responses = await Promise.all([`bootstrap-${suffix}`, `bootstrap-race-${suffix}`].map(rootName => fetch(`${url}/_host/bootstrap`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ rootName }),
  })));
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  const initialized = responses.find(response => response.status === 201)!;
  const conflict = responses.find(response => response.status === 409)!;
  const root = await initialized.json() as { id: string; name: string; localState: string; provisioningState: string };
  const error = await conflict.json() as { code: string };
  assert.match(root.name, /^bootstrap(-race)?-/);
  assert.equal(root.localState, 'INACTIVE');
  assert.equal(root.provisioningState, 'PENDING');
  assert.equal(error.code, 'ALREADY_INITIALIZED');
  assert.equal(JSON.stringify(root).includes(credential), false);
  assert.equal(JSON.stringify(error).includes(credential), false);
  assert.equal((await fixture.pool.query('SELECT id FROM foundation.tenant WHERE id=$1', [root.id])).rowCount, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.bootstrap')).rows[0]?.n, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.administrator WHERE subject_id=$1 AND is_owner', [subjectId])).rows[0]?.n, 1);
});
