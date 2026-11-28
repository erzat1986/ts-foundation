import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgAdministratorService, PgSessionIdentityAdapter, PgTenantRegistryService } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from '../pg/fixture.js';
import { startE2ENestHost } from './application.js';
import { createE2EHostIdentity } from './identity-cookie.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('cookie session is freshly verified, scope changes are authorized, and sign-out revokes it', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `e2e-identity-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['*']::text[],true,'ACTIVE',1)`, [`e2e-owner-${suffix}`, subjectId]);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, 'platform');
  const root = await new PgTenantRegistryService(fixture.pool, { clock: { now: () => new Date().toISOString() } })
    .createTenant(actor, { name: `e2e-identity-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const profileSubjectId = `e2e-profile-${suffix}`;
  await identity.registerSubject(profileSubjectId);
  await new PgAdministratorService(fixture.pool).grantAdministrator(actor, {
    subjectId: profileSubjectId, scope: { type: 'SUBTREE', tenantId: root.id }, actions: ['tenant:read'], isOwner: false,
  });
  const runtime = createE2EHostIdentity(fixture.pool, {
    subjectId, initialTenantId: root.id, secretRefs: {
      CONFIG: 'secret-ref-' + suffix + '-config',
      DATA_SOURCE: 'secret-ref-' + suffix + '-datasource',
      THIRD_PARTY_MAPPING: 'secret-ref-' + suffix + '-third-mapping',
    },
    profiles: { limited: { subjectId: profileSubjectId, initialTenantId: root.id } },
  });

  await assert.rejects(runtime.verify({ headers: {} }), /E2E_SESSION_UNAUTHENTICATED/);
  const issued = await runtime.signIn();
  const request = { headers: { cookie: `tenant_e2e_session=${issued.cookieValue}` } };
  assert.equal((await runtime.session(request))?.currentTenantId, root.id);
  assert.equal((await runtime.verify(request)).subjectId, subjectId);
  const configSecretRef = await runtime.selectSecretRef(request, 'CONFIG');
  const datasourceSecretRef = await runtime.selectSecretRef(request, 'DATA_SOURCE');
  const thirdMappingSecretRef = await runtime.selectSecretRef(request, 'THIRD_PARTY_MAPPING');
  assert.deepEqual([configSecretRef, datasourceSecretRef, thirdMappingSecretRef], [
    `secret-ref-${suffix}-config`, `secret-ref-${suffix}-datasource`, `secret-ref-${suffix}-third-mapping`,
  ]);
  assert.equal(new Set([configSecretRef, datasourceSecretRef, thirdMappingSecretRef]).size, 3);
  const limited = await runtime.signIn('limited');
  assert.equal((await runtime.verify({ headers: { cookie: `tenant_e2e_session=${limited.cookieValue}` } })).subjectId, profileSubjectId);
  await assert.rejects(runtime.signIn('not-allowlisted'));

  const unauthorizedTenant = `e2e-unmanaged-${suffix}`;
  await assert.rejects(runtime.selectTenant(request, unauthorizedTenant));
  await runtime.signOut(request);
  assert.equal(await runtime.session(request), null);
  await assert.rejects(runtime.verify(request));
});

test('session endpoint propagates database failures instead of treating them as anonymous', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `e2e-db-failure-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['*']::text[],true,'ACTIVE',1)`, [`e2e-owner-db-${suffix}`, subjectId]);
  const seedCredential = await identity.issueSession(subjectId, 60_000);
  const seedActor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(seedCredential, 'platform');
  const tenant = await new PgTenantRegistryService(fixture.pool, { clock: { now: () => new Date().toISOString() } })
    .createTenant(seedActor, { name: `e2e-db-failure-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  let unavailable = false;
  const pool = new Proxy(fixture.pool, { get(target, property, receiver) {
    if (property === 'query') return (sql: unknown, ...args: unknown[]) => {
      if (unavailable && typeof sql === 'string' && /FROM foundation\.identity_session/.test(sql)) throw new Error('E2E_DATABASE_UNAVAILABLE');
      return target.query(sql as never, ...args as never[]);
    };
    const value = Reflect.get(target, property, receiver) as unknown;
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const runtime = createE2EHostIdentity(pool, { subjectId, initialTenantId: tenant.id, secretRefs: {
    CONFIG:'opaque-config',DATA_SOURCE:'opaque-datasource',THIRD_PARTY_MAPPING:'opaque-third-mapping',
  } });
  const issued = await runtime.signIn();
  unavailable = true;
  await assert.rejects(runtime.session({ headers: { cookie: `tenant_e2e_session=${issued.cookieValue}` } }), /E2E_DATABASE_UNAVAILABLE/);
});

test('Nest API enforces cookie identity, tenant authorization, and sign-out revocation', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `e2e-http-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['*']::text[],true,'ACTIVE',1)`, [`e2e-http-owner-${suffix}`, subjectId]);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, 'platform');
  const root = await new PgTenantRegistryService(fixture.pool, { clock: { now: () => new Date().toISOString() } })
    .createTenant(actor, { name: `e2e-http-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const registry = new PgTenantRegistryService(fixture.pool, { clock: { now: () => new Date().toISOString() } });
  const unrelatedRoot = await registry.createTenant(actor, { name: `e2e-unrelated-${suffix}`, parentId: null, isolationMode: 'SHARED' });
  const limitedSubject = `e2e-limited-${suffix}`;
  await identity.registerSubject(limitedSubject);
  await new PgAdministratorService(fixture.pool).grantAdministrator(actor, {
    subjectId: limitedSubject, scope: { type: 'SUBTREE', tenantId: root.id }, actions: ['tenant:read'], isOwner: false,
  });
  const host = await startE2ENestHost(fixture.pool, { subjectId: limitedSubject, initialTenantId: root.id, secretRefs: {
    CONFIG: 'opaque-' + suffix + '-config',
    DATA_SOURCE: 'opaque-' + suffix + '-datasource',
    THIRD_PARTY_MAPPING: 'opaque-' + suffix + '-third-mapping',
  } });
  try {
    const anonymous = await fetch(`${host.url}/api/v1/tenants`);
    assert.equal(anonymous.status, 401);
    const signedIn = await fetch(`${host.url}/_e2e/sign-in`, { method: 'POST' });
    assert.equal(signedIn.status, 201);
    const cookie = signedIn.headers.get('set-cookie')?.split(';', 1)[0];
    assert.ok(cookie);
    const session = await fetch(`${host.url}/_e2e/session`, { headers: { cookie } });
    assert.equal(session.status, 200);
    assert.equal((await session.json() as { session: { currentTenantId: string } }).session.currentTenantId, root.id);
    for (const [purpose, expectedSecretRef] of [
      ['CONFIG', 'opaque-' + suffix + '-config'],
      ['DATA_SOURCE', 'opaque-' + suffix + '-datasource'],
      ['THIRD_PARTY_MAPPING', 'opaque-' + suffix + '-third-mapping'],
    ] as const) {
      const secretSelectionResponse: Response = await fetch(`${host.url}/_e2e/select-secret-ref`, {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ purpose }),
      });
      assert.equal(secretSelectionResponse.status, 201);
      assert.deepEqual(await secretSelectionResponse.json(), { secretRef: expectedSecretRef });
    }
    const forbidden = await fetch(`${host.url}/_e2e/select-tenant`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ tenantId: `missing-${suffix}` }),
    });
    assert.equal(forbidden.status, 404);
    const deniedScope = await fetch(`${host.url}/_e2e/select-tenant`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ tenantId: unrelatedRoot.id }),
    });
    assert.equal(deniedScope.status, 403);
    const signedOut = await fetch(`${host.url}/_e2e/sign-out`, { method: 'POST', headers: { cookie } });
    assert.equal(signedOut.status, 201);
    const revoked = await fetch(`${host.url}/api/v1/tenants`, { headers: { cookie } });
    assert.equal(revoked.status, 401);
  } finally { await host.close(); }
});

\n