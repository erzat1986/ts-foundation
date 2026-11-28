import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import Fastify from 'fastify';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgAdministratorService, PgSessionIdentityAdapter, PgTenantRegistryService } from '@ts-foundation/tenant-postgres';
import type { TenantFastifyRequest } from '@ts-foundation/tenant-fastify';
import { registerTenantApi } from '../../examples/fastify/tenant-api.js';
import { createPgFixture } from './fixture.js';
import { startE2ENestHost } from '../e2e-host/application.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('Nest and Fastify produce matching authorization, tenant-state, and effective-config results over the same PostgreSQL state', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const ownerSubjectId = `e2e-parity-owner-${suffix}`;
  const readerSubjectId = `e2e-parity-reader-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(ownerSubjectId);
  await identity.registerSubject(readerSubjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['*']::text[],true,'ACTIVE',1)`, [`e2e-parity-owner-grant-${suffix}`, ownerSubjectId]);
  const ownerCredential = await identity.issueSession(ownerSubjectId, 60_000);
  const owner = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(ownerCredential, 'platform');
  const registry = new PgTenantRegistryService(fixture.pool, { clock: { now: () => new Date().toISOString() } });
  const root = await registry.createTenant(owner, { name: `e2e-adapter-parity-root-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const createChild = (name: string) => registry.createTenant({ ...owner, selectedTenantId: root.id }, {
    name: `e2e-adapter-parity-${name}-${suffix}`, parentId: root.id, isolationMode: 'SHARED',
  });
  const source = await createChild('source');
  const target = await createChild('target');
  const hidden = await createChild('hidden');
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE',provisioning_state='READY' WHERE id=ANY($1::text[])",
    [[root.id, source.id, target.id, hidden.id]]);
  const administrators = new PgAdministratorService(fixture.pool);
  for (const tenantId of [source.id, target.id]) {
    await administrators.grantAdministrator(owner, {
      subjectId: readerSubjectId, scope: { type: 'SUBTREE', tenantId }, actions: ['tenant:read', 'config:read'], isOwner: false,
    });
  }

  const host = await startE2ENestHost(fixture.pool, {
    subjectId: ownerSubjectId,
    initialTenantId: root.id,
    secretRefs: {
      CONFIG: `opaque-parity-${suffix}-config`,
      DATA_SOURCE: `opaque-parity-${suffix}-datasource`,
      THIRD_PARTY_MAPPING: `opaque-parity-${suffix}-third-mapping`,
    },
    profiles: { reader: { subjectId: readerSubjectId, initialTenantId: source.id } },
  });
  const fastify = Fastify();
  try {
    registerTenantApi(fastify, {
      identityVerifier: { async verify(request: TenantFastifyRequest) { return host.identity.verify(request); } },
      handlers: host.handlers,
    });
    await fastify.listen({ host: '127.0.0.1', port: 0 });
    const fastifyAddress = fastify.server.address();
    if (!fastifyAddress || typeof fastifyAddress === 'string') throw new Error('PARITY_FASTIFY_LISTENER_MISSING');
    const fastifyUrl = `http://127.0.0.1:${fastifyAddress.port}`;

    const scope = { type: 'TENANT' as const, tenantId: target.id };
    const group = await host.services.config.createGroup(owner, {
      scope, parentId: null, name: `e2e-adapter-parity-group-${suffix}`, orderKey: 'a', expectedScopeVersion: 1,
    });
    await host.services.config.createValue(owner, {
      scope, parentId: group.id, name: 'parity-value', orderKey: 'a', namespace: 'adapter-parity', key: suffix,
      setting: { mode: 'SET', value: `value-${suffix}` }, expectedScopeVersion: 2,
    });

    const limited = await host.identity.signIn('reader');
    const cookie = `tenant_e2e_session=${limited.cookieValue}`;
    let requestSequence = 0;
    const compare = async (path: string, expectedStatus: number) => {
      const requestId = `adapter-parity-${++requestSequence}`;
      const headers = { cookie, 'x-request-id': requestId };
      const [nestResponse, fastifyResponse] = await Promise.all([
        fetch(`${host.url}${path}`, { headers }),
        fetch(`${fastifyUrl}${path}`, { headers }),
      ]);
      const [nestBody, fastifyBody] = await Promise.all([nestResponse.json(), fastifyResponse.json()]);
      assert.equal(nestResponse.status, expectedStatus, `Nest ${path}`);
      assert.equal(fastifyResponse.status, expectedStatus, `Fastify ${path}`);
      assert.deepEqual(fastifyBody, nestBody, `response parity for ${path}`);
      return nestBody as Record<string, unknown>;
    };

    const directory = await compare('/api/v1/tenants?search=e2e-adapter-parity', 200) as {
      items: readonly { id: string }[];
    };
    assert.deepEqual(directory.items.map(item => item.id).sort(), [source.id, target.id].sort());

    const tenant = await compare(`/api/v1/tenants/${encodeURIComponent(target.id)}`, 200) as {
      id: string; localState: string; provisioningState: string; effectiveActive: boolean;
    };
    assert.deepEqual(tenant, {
      id: target.id, name: `e2e-adapter-parity-target-${suffix}`, parentId: root.id, description: '', orderKey: `e2e-adapter-parity-target-${suffix}`,
      localState: 'ACTIVE', provisioningState: 'READY', isolationMode: 'SHARED', version: 1,
      effectiveActive: true, blockingAncestorId: null, leaf: true,
    });

    const effectiveConfig = await compare(`/api/v1/tenants/${encodeURIComponent(target.id)}/effective-configs?limit=20`, 200) as {
      items: readonly { namespace: string; key: string; value?: string; sourceTenantId: string }[];
    };
    assert.ok(effectiveConfig.items.some(item => item.namespace === 'adapter-parity' && item.key === suffix &&
      item.value === `value-${suffix}` && item.sourceTenantId === target.id));
    await compare(`/api/v1/tenants/${encodeURIComponent(hidden.id)}`, 403);
    await compare(`/api/v1/tenants/${encodeURIComponent(hidden.id)}/effective-configs?limit=20`, 403);
  } finally {
    await fastify.close();
    await host.close();
  }
});

test('Nest API reports identity database failures as unavailable, not unauthenticated', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `e2e-http-db-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['*']::text[],true,'ACTIVE',1)`, [`e2e-http-db-owner-${suffix}`, subjectId]);
  const seedActor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(
    await identity.issueSession(subjectId, 60_000), 'platform',
  );
  const tenant = await new PgTenantRegistryService(fixture.pool, { clock: { now: () => new Date().toISOString() } })
    .createTenant(seedActor, { name: `e2e-http-db-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  let unavailable = false;
  const applicationPool = new Proxy(fixture.pool, { get(target, property, receiver) {
    if (property === 'query') return (sql: unknown, ...args: unknown[]) => {
      if (unavailable && typeof sql === 'string' && /FROM foundation\.identity_session/.test(sql)) throw new Error('E2E_DATABASE_UNAVAILABLE');
      return target.query(sql as never, ...args as never[]);
    };
    const value = Reflect.get(target, property, receiver) as unknown;
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const host = await startE2ENestHost(applicationPool, { subjectId, initialTenantId: tenant.id, secretRefs: {
    CONFIG: `opaque-${suffix}-config`, DATA_SOURCE: `opaque-${suffix}-datasource`,
    THIRD_PARTY_MAPPING: `opaque-${suffix}-third-mapping`,
  } });
  try {
    const signedIn = await fetch(`${host.url}/_e2e/sign-in`, { method: 'POST' });
    assert.equal(signedIn.status, 201);
    const cookie = signedIn.headers.get('set-cookie')?.split(';', 1)[0];
    assert.ok(cookie);
    unavailable = true;
    const response = await fetch(`${host.url}/api/v1/tenants`, { headers: { cookie } });
    assert.equal(response.status, 503);
  } finally { await host.close(); }
});
