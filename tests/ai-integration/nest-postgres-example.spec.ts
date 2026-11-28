import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { TenantError } from '@ts-foundation/tenant-core';
import { PgBusinessPermitService } from '@ts-foundation/tenant-postgres';
import { createExampleApplication } from '../../examples/nest-postgres/src/application.js';
import { seedExample } from '../../examples/nest-postgres/src/seed.js';
import { runExampleJob } from '../../examples/nest-postgres/src/business-data.js';

const connectionString = process.env['DATABASE_URL'];
if (!connectionString) throw new Error('AI_INTEGRATION_DATABASE_URL_REQUIRED');
const businessAdminConnectionString = process.env['TENANT_DATA_ADMIN_DATABASE_URL'];
const businessConnectionString = process.env['TENANT_DATA_DATABASE_URL'];
const dataSourceId = process.env['EXAMPLE_DATA_SOURCE_ID'];
if (!businessAdminConnectionString || !businessConnectionString || !dataSourceId) throw new Error('AI_INTEGRATION_DATA_SOURCE_REQUIRED');
const pool = new Pool({ connectionString, max: 10 });
const businessAdminPool = new Pool({ connectionString: businessAdminConnectionString, max: 2 });
const configPrefix = `ai-config-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
const configParentId = `${configPrefix}-parent`;
const configGrandId = `${configPrefix}-grand`;
const seedA = await seedExample(pool, `${configPrefix}-child`, {
  ancestors: [{ id: configParentId, name: 'Config parent' }, { id: configGrandId, name: 'Config grandparent' }],
});
const seedB = await seedExample(pool, `ai-b-${randomUUID().replaceAll('-', '').slice(0, 8)}`);
const seedWithoutGrant = await seedExample(pool, `ai-nogrant-${randomUUID().replaceAll('-', '').slice(0, 6)}`, { grantOrders: false });
const seedRevoked = await seedExample(pool, `ai-revoked-${randomUUID().replaceAll('-', '').slice(0, 6)}`);
const seedExpired = await seedExample(pool, `ai-expired-${randomUUID().replaceAll('-', '').slice(0, 6)}`);
await pool.query('UPDATE foundation.identity_session SET expires_at=clock_timestamp()-interval \'1 second\' WHERE token_hash=$1',
  [createHash('sha256').update(seedExpired.credential).digest('hex')]);
await businessAdminPool.query(
  `INSERT INTO foundation_data.example_order(tenant_id,id,payload)
   VALUES($1,$3,$4::jsonb),($2,$3,$5::jsonb),($2,$6,$7::jsonb)`,
  [seedA.tenantId, seedB.tenantId, 'shared-order', JSON.stringify({ marker: 'tenant-a' }), JSON.stringify({ marker: 'tenant-b' }),
    `private-order-${configPrefix}`, JSON.stringify({ marker: 'tenant-b-private' })],
);
await businessAdminPool.query(`INSERT INTO foundation_data.example_file(tenant_id,id,file_name,media_type,byte_size,storage_key)
  VALUES($1,'shared-file',$3,'text/plain',11,'opaque-storage-a'),($2,'shared-file',$4,'text/plain',11,'opaque-storage-b'),
    ($2,$5,'private-b.txt','text/plain',12,'opaque-storage-b-private')`,
  [seedA.tenantId, seedB.tenantId, 'tenant-a.txt', 'tenant-b.txt', `private-file-${configPrefix}`]);
for (const seed of [seedA, seedB]) {
  await pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
    valid_from,expires_at,state,version,issued_by)
    VALUES($1,$2,$3,'files',ARRAY['read'],false,clock_timestamp()-interval '1 minute',
      clock_timestamp()+interval '1 hour','ACTIVE',1,$2)`, [`${seed.tenantId}-files-grant`, seed.subjectId, seed.tenantId]);
}
const configLayers = [
  { scopeId: 'PLATFORM', tenantId: null, id: `${configPrefix}-platform-value`, value: 'platform' },
  { scopeId: `TENANT:${configGrandId}`, tenantId: configGrandId, id: `${configPrefix}-grand-value`, value: 'grandparent' },
  { scopeId: `TENANT:${configParentId}`, tenantId: configParentId, id: `${configPrefix}-parent-value`, value: 'parent' },
  { scopeId: `TENANT:${seedA.tenantId}`, tenantId: seedA.tenantId, id: `${configPrefix}-child-value`, value: 'child' },
];
for (const layer of configLayers) {
  if (layer.tenantId) await pool.query(
    "INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES($1,'TENANT',$2,1) ON CONFLICT(id) DO NOTHING",
    [layer.scopeId, layer.tenantId],
  );
  const groupId = `${layer.id}-group`;
  await pool.query(
    "INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES($1,$2,NULL,'GROUP','app','a','ACTIVE',1)",
    [groupId, layer.scopeId],
  );
  await pool.query(
    "INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting) VALUES($1,$2,$3,'VALUE','banner','a','ACTIVE',1,'app','banner',$4::jsonb)",
    [layer.id, layer.scopeId, groupId, JSON.stringify({ mode: 'SET', value: layer.value })],
  );
}
const application = await createExampleApplication(pool, {
  // 配置有效的纯合成开通计划，让未授权请求进入真实管理授权检查；测试不会运行外部provider。
  tenantProvisioningPlanFactory: () => ({ targetKind: 'CREATE_NEW', providerId: 'test-postgres',
    targetRef: 'test-target', migrationPolicyId: 'test-policy',
    routes: [{ moduleId: 'example-orders', alias: 'default', expectedBindingVersion: null }] }),
  createBusinessPool(route) {
    if (route.sourceId !== dataSourceId) throw new Error('AI_INTEGRATION_UNEXPECTED_DATA_SOURCE');
    return new Pool({ connectionString: businessConnectionString, max: 10 });
  },
  grantExpansionApproval: { async assertGrantExpansionPreapproved(_actor, request) {
    if (request.added.length) throw new TenantError('FORBIDDEN');
  } },
});
const baseUrl = await application.listen(0);
after(async () => { await application.close(); await businessAdminPool.end(); await pool.end(); });

test('clean host applies the nested data-plane effect receipt migration to tenant_data', async () => {
  const result = await businessAdminPool.query<{
    rowSecurity: boolean;
    forceRowSecurity: boolean;
    insertPolicy: boolean;
    selectPolicy: boolean;
  }>(`SELECT c.relrowsecurity AS "rowSecurity",
      c.relforcerowsecurity AS "forceRowSecurity",
      EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = c.oid AND polname = 'effect_commit_insert') AS "insertPolicy",
      EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = c.oid AND polname = 'effect_commit_select') AS "selectPolicy"
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'foundation_data' AND c.relname = 'effect_commit'`);
  assert.deepEqual(result.rows[0], {
    rowSecurity: true, forceRowSecurity: true, insertPolicy: true, selectPolicy: true,
  });
});

test('PUBLIC cannot connect to tenant_data or use the public schema', async () => {
  const privileges = await businessAdminPool.query<{
    publicCanConnect: boolean;
    publicCanCreateInPublicSchema: boolean;
    publicCanUsePublicSchema: boolean;
  }>(`SELECT
    COALESCE((
      SELECT bool_or(acl.privilege_type = 'CONNECT')
      FROM pg_database d
      CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) acl
      WHERE d.datname = current_database() AND acl.grantee = 0
    ), false) AS "publicCanConnect",
    COALESCE((
      SELECT bool_or(acl.privilege_type = 'CREATE')
      FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) acl
      WHERE n.nspname = 'public' AND acl.grantee = 0
    ), false) AS "publicCanCreateInPublicSchema",
    COALESCE((
      SELECT bool_or(acl.privilege_type = 'USAGE')
      FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) acl
      WHERE n.nspname = 'public' AND acl.grantee = 0
    ), false) AS "publicCanUsePublicSchema"`);
  assert.deepEqual(privileges.rows[0], {
    publicCanConnect: false,
    publicCanCreateInPublicSchema: false,
    publicCanUsePublicSchema: false,
  });
});

test('seedExample rolls back its identity and hierarchy if route publication fails', async () => {
  const prefix = `rollback-${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  await pool.query(`CREATE OR REPLACE FUNCTION foundation.fail_example_seed_route() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.binding_id LIKE 'rollback-%' THEN RAISE EXCEPTION 'EXAMPLE_SEED_ROUTE_FAILURE'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fail_example_seed_route BEFORE INSERT ON foundation.data_route
    FOR EACH ROW EXECUTE FUNCTION foundation.fail_example_seed_route()`);
  try {
    await assert.rejects(seedExample(pool, prefix), /EXAMPLE_SEED_ROUTE_FAILURE/);
    const remaining = await pool.query<{ subjects: number; tenants: number; sessions: number }>(
      `SELECT
        (SELECT count(*)::int FROM foundation.identity_subject WHERE id=$1) AS subjects,
        (SELECT count(*)::int FROM foundation.tenant WHERE id=$2) AS tenants,
        (SELECT count(*)::int FROM foundation.identity_session WHERE subject_id=$1) AS sessions`,
      [`${prefix}-admin`, `${prefix}-root`],
    );
    assert.deepEqual(remaining.rows[0], { subjects: 0, tenants: 0, sessions: 0 });
  } finally {
    await pool.query('DROP TRIGGER IF EXISTS fail_example_seed_route ON foundation.data_route');
    await pool.query('DROP FUNCTION IF EXISTS foundation.fail_example_seed_route()');
  }
});

test('public Nest + PostgreSQL example verifies each request and ignores forged tenant claims', async () => {
  assert.equal(Object.hasOwn(application.handlers, 'get_api_v1_tenants_tenantId_isolation_migrations'), true);
  const route = `${baseUrl}/api/v1/tenants/${encodeURIComponent(seedA.tenantId)}`;
  const valid = await fetch(route, { headers: { authorization: `Bearer ${seedA.credential}`, 'x-tenant-id': seedA.tenantId } });
  assert.equal(valid.status, 200);

  const missing = await fetch(route, { headers: { 'x-tenant-id': seedA.tenantId } });
  assert.equal(missing.status, 401);
  const malformed = await fetch(route, { headers: { authorization: 'Bearer invalid', 'x-tenant-id': seedA.tenantId } });
  assert.equal(malformed.status, 401);
  const unknownCredential = await fetch(route, { headers: { authorization: `Bearer ${'A'.repeat(43)}`, 'x-tenant-id': seedA.tenantId } });
  assert.equal(unknownCredential.status, 401);

  const forgedScope = await fetch(route, {
    headers: { authorization: `Bearer ${seedA.credential}`, 'x-tenant-id': seedB.tenantId },
  });
  assert.equal(forgedScope.status, 403);

  const forgedAdministratorBody = await fetch(`${baseUrl}/api/v1/tenants`, {
    method: 'POST', headers: { authorization: `Bearer ${seedA.credential}`, 'x-tenant-id': seedA.tenantId, 'content-type': 'application/json' },
    body: JSON.stringify({ id: `${seedA.tenantId}-forged`, tenantId: seedA.tenantId, scope: 'PLATFORM', actions: ['*'], name: 'forged' }),
  });
  assert.equal(forgedAdministratorBody.status, 422);
  assert.equal((await pool.query('SELECT 1 FROM foundation.tenant WHERE id=$1', [`${seedA.tenantId}-forged`])).rowCount, 0);
  const unauthorizedParent = await fetch(`${baseUrl}/api/v1/tenants`, {
    method: 'POST', headers: { authorization: `Bearer ${seedA.credential}`, 'x-tenant-id': seedA.tenantId,
      'content-type': 'application/json', 'idempotency-key': `unauthorized-${randomUUID()}` },
    body: JSON.stringify({ name: 'Unauthorized child', parentId: seedB.tenantId, isolationMode: 'SHARED' }),
  });
  assert.equal(unauthorizedParent.status, 403);
  assert.equal((await pool.query("SELECT 1 FROM foundation.tenant WHERE name='Unauthorized child'")).rowCount, 0);

  await pool.query('UPDATE foundation.identity_subject SET session_version=session_version+1 WHERE id=$1', [seedRevoked.subjectId]);
  const revoked = await fetch(`${baseUrl}/api/v1/tenants/${encodeURIComponent(seedRevoked.tenantId)}`, {
    headers: { authorization: `Bearer ${seedRevoked.credential}`, 'x-tenant-id': seedRevoked.tenantId },
  });
  assert.equal(revoked.status, 401);
  const expired = await fetch(`${baseUrl}/api/v1/tenants/${encodeURIComponent(seedExpired.tenantId)}`, {
    headers: { authorization: `Bearer ${seedExpired.credential}`, 'x-tenant-id': seedExpired.tenantId },
  });
  assert.equal(expired.status, 401);
  await assert.rejects(runExampleJob(application.identityVerifier, application.businessData,
    seedRevoked.credential, seedRevoked.tenantId));
});

test('RLS protects ID, list, export, concurrent HTTP calls and freshly authorized jobs', async () => {
  const runtimePool = new Pool({ connectionString: businessConnectionString, max: 1 });
  try {
    const databasePrivileges = await runtimePool.query<{
      can_connect: boolean;
      can_create_database_objects: boolean;
      can_create_temp_objects: boolean;
      public_database_privileges: string[];
      public_schema_privileges: string[];
    }>(
      `SELECT has_database_privilege(current_user, current_database(), 'CONNECT') AS can_connect,
              has_database_privilege(current_user, current_database(), 'CREATE') AS can_create_database_objects,
              has_database_privilege(current_user, current_database(), 'TEMP') AS can_create_temp_objects,
              ARRAY(
                SELECT acl.privilege_type
                FROM pg_database d
                CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) acl
                WHERE d.datname = current_database() AND acl.grantee = 0
                  AND acl.privilege_type IN ('CONNECT', 'CREATE', 'TEMPORARY')
              ) AS public_database_privileges,
              ARRAY(
                SELECT 1
                FROM pg_namespace n
                CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) acl
                WHERE n.nspname = 'public' AND acl.grantee = 0
              ) AS public_schema_privileges`,
    );
    assert.deepEqual(databasePrivileges.rows[0], {
      can_connect: true,
      can_create_database_objects: false,
      can_create_temp_objects: false,
      public_database_privileges: [],
      public_schema_privileges: [],
    });

    const roles = (await runtimePool.query<{ relname: string; rolsuper: boolean; rolbypassrls: boolean; table_owner: string; runtime_role: string }>(
      `SELECT c.relname,r.rolsuper,r.rolbypassrls,pg_get_userbyid(c.relowner) AS table_owner,current_user AS runtime_role
       FROM pg_roles r JOIN pg_class c ON c.relnamespace='foundation_data'::regnamespace
       WHERE r.rolname=current_user AND c.relname=ANY($1::text[])`, [['example_order', 'example_file']],
    )).rows;
    assert.equal(roles.length, 2);
    for (const role of roles) {
      assert.equal(role.rolsuper, false, role.relname);
      assert.equal(role.rolbypassrls, false, role.relname);
      assert.notEqual(role.runtime_role, role.table_owner, role.relname);
    }
  } finally { await runtimePool.end(); }
  const source = await readFile(new URL('../../examples/nest-postgres/src/business-data.ts', import.meta.url), 'utf8');
  assert.equal(/WHERE\s+tenant_id/i.test(source), false);

  const headers = (seed: typeof seedA) => ({ authorization: `Bearer ${seed.credential}`, 'x-tenant-id': seed.tenantId });
  const actorA = await application.identityVerifier.verify({ method: 'GET', headers: headers(seedA) });
  assert.equal(actorA.selectedTenantId, seedA.tenantId);
  const permit = new PgBusinessPermitService(pool);
  await permit.runAuthorizedOperation(actorA, { targetTenantId: seedA.tenantId, resource: 'orders', action: 'read' },
    'READ', async () => 'authorized', { route: { moduleId: 'example-orders', alias: 'default' } });
  assert.deepEqual(await application.businessData.listOrders(actorA), {
    items: [{ id: 'shared-order', payload: { marker: 'tenant-a' } }], nextCursor: null,
  });
  const responseA = await fetch(`${baseUrl}/example/orders/shared-order`, { headers: headers(seedA) });
  const responseB = await fetch(`${baseUrl}/example/orders/shared-order`, { headers: headers(seedB) });
  assert.deepEqual(await responseA.json(), { id: 'shared-order', payload: { marker: 'tenant-a' } });
  assert.deepEqual(await responseB.json(), { id: 'shared-order', payload: { marker: 'tenant-b' } });
  for (const suffix of ['', '/export']) {
    const [listA, listB] = await Promise.all([
      fetch(`${baseUrl}/example/orders${suffix}`, { headers: headers(seedA) }),
      fetch(`${baseUrl}/example/orders${suffix}`, { headers: headers(seedB) }),
    ]);
    assert.equal(listA.status, 200, JSON.stringify(await listA.clone().json()));
    assert.equal(listB.status, 200, JSON.stringify(await listB.clone().json()));
    assert.deepEqual(await listA.json(), {
      items: [{ id: 'shared-order', payload: { marker: 'tenant-a' } }], nextCursor: null,
    });
    const expectedB = [
      { id: `private-order-${configPrefix}`, payload: { marker: 'tenant-b-private' } },
      { id: 'shared-order', payload: { marker: 'tenant-b' } },
    ];
    assert.deepEqual(await listB.json(), { items: expectedB, nextCursor: null });
  }
  const firstOrderPage = await fetch(`${baseUrl}/example/orders?limit=1`, { headers: headers(seedB) });
  assert.equal(firstOrderPage.status, 200);
  const firstOrderBody = await firstOrderPage.json() as { items: unknown[]; nextCursor: string | null };
  assert.deepEqual(firstOrderBody.items, [{ id: `private-order-${configPrefix}`, payload: { marker: 'tenant-b-private' } }]);
  assert.equal(firstOrderBody.nextCursor, `private-order-${configPrefix}`);
  assert.ok(firstOrderBody.nextCursor);
  const secondOrderPage = await fetch(`${baseUrl}/example/orders?limit=1&cursor=${encodeURIComponent(firstOrderBody.nextCursor)}`,
    { headers: headers(seedB) });
  assert.deepEqual(await secondOrderPage.json(), {
    items: [{ id: 'shared-order', payload: { marker: 'tenant-b' } }], nextCursor: null,
  });
  for (const query of ['?limit=0', '?limit=101', '?limit=abc', `?cursor=${'x'.repeat(129)}`]) {
    const invalidPage = await fetch(`${baseUrl}/example/orders${query}`, { headers: headers(seedB) });
    assert.equal(invalidPage.status, 422, query);
  }
  const denied = await fetch(`${baseUrl}/example/orders`, { headers: headers(seedWithoutGrant) });
  assert.equal(denied.status, 403);

  const requests = await Promise.all([
    ...Array.from({ length: 100 }, () => fetch(`${baseUrl}/example/orders/shared-order`, { headers: headers(seedA) })),
    ...Array.from({ length: 100 }, () => fetch(`${baseUrl}/example/orders/shared-order`, { headers: headers(seedB) })),
  ]);
  const payloads = await Promise.all(requests.map(response => response.json() as Promise<{ payload: { marker: string } }>));
  assert.equal(payloads.slice(0, 100).every(order => order.payload.marker === 'tenant-a'), true);
  assert.equal(payloads.slice(100).every(order => order.payload.marker === 'tenant-b'), true);

  const jobs = await Promise.all([
    ...Array.from({ length: 100 }, () => runExampleJob(application.identityVerifier, application.businessData, seedA.credential, seedA.tenantId)),
    ...Array.from({ length: 100 }, () => runExampleJob(application.identityVerifier, application.businessData, seedB.credential, seedB.tenantId)),
  ]);
  const expectedJobA = [{ id: 'shared-order', payload: { marker: 'tenant-a' } }];
  const expectedJobB = [
    { id: `private-order-${configPrefix}`, payload: { marker: 'tenant-b-private' } },
    { id: 'shared-order', payload: { marker: 'tenant-b' } },
  ];
  for (const page of jobs.slice(0, 100)) assert.deepEqual(page, { items: expectedJobA, nextCursor: null });
  for (const page of jobs.slice(100)) assert.deepEqual(page, { items: expectedJobB, nextCursor: null });
  assert.deepEqual(await runExampleJob(application.identityVerifier, application.businessData,
    seedB.credential, seedB.tenantId, { limit: 1, cursor: `private-order-${configPrefix}` }), {
    items: [{ id: 'shared-order', payload: { marker: 'tenant-b' } }], nextCursor: null,
  });
});

test('T08 order batch and file metadata paths isolate rows and hide unauthorized IDs as not found', async () => {
  const headers = (seed: typeof seedA) => ({ authorization: `Bearer ${seed.credential}`, 'x-tenant-id': seed.tenantId });
  const orderBatch = await fetch(`${baseUrl}/example/orders?ids=shared-order,private-order-${configPrefix},missing-order`, {
    headers: headers(seedA),
  });
  assert.equal(orderBatch.status, 200);
  assert.deepEqual(await orderBatch.json(), {
    items: [{ id: 'shared-order', payload: { marker: 'tenant-a' } }], nextCursor: null,
  });
  const oversizedBatch = await fetch(`${baseUrl}/example/orders/batch?ids=${Array.from({ length: 101 }, (_, index) => `id-${index}`).join(',')}`,
    { headers: headers(seedA) });
  assert.equal(oversizedBatch.status, 422);

  const privateOrder = `private-order-${configPrefix}`;
  const [foreignOrderResponse, missingOrderResponse] = await Promise.all([
    fetch(`${baseUrl}/example/orders/${encodeURIComponent(privateOrder)}`, { headers: headers(seedA) }),
    fetch(`${baseUrl}/example/orders/${encodeURIComponent('never-created-order')}`, { headers: headers(seedA) }),
  ]);
  assert.equal(foreignOrderResponse.status, 404);
  assert.equal(missingOrderResponse.status, 404);
  const [foreignOrderBody, missingOrderBody] = await Promise.all([foreignOrderResponse.json(), missingOrderResponse.json()]);
  assert.deepEqual(publicErrorContract(foreignOrderBody), publicErrorContract(missingOrderBody));

  const [fileA, fileB] = await Promise.all([
    fetch(`${baseUrl}/example/files/shared-file`, { headers: headers(seedA) }),
    fetch(`${baseUrl}/example/files/shared-file`, { headers: headers(seedB) }),
  ]);
  assert.equal(fileA.status, 200);
  assert.equal(fileB.status, 200);
  assert.deepEqual(await fileA.json(), { id: 'shared-file', fileName: 'tenant-a.txt', mediaType: 'text/plain', byteSize: 11 });
  assert.deepEqual(await fileB.json(), { id: 'shared-file', fileName: 'tenant-b.txt', mediaType: 'text/plain', byteSize: 11 });

  for (const path of ['/example/files', '/example/files/export']) {
    const [listA, listB] = await Promise.all([
      fetch(`${baseUrl}${path}`, { headers: headers(seedA) }),
      fetch(`${baseUrl}${path}`, { headers: headers(seedB) }),
    ]);
    assert.equal(listA.status, 200);
    assert.equal(listB.status, 200);
    assert.deepEqual(await listA.json(), {
      items: [{ id: 'shared-file', fileName: 'tenant-a.txt', mediaType: 'text/plain', byteSize: 11 }], nextCursor: null,
    });
    assert.deepEqual(await listB.json(), { items: [
      { id: `private-file-${configPrefix}`, fileName: 'private-b.txt', mediaType: 'text/plain', byteSize: 12 },
      { id: 'shared-file', fileName: 'tenant-b.txt', mediaType: 'text/plain', byteSize: 11 },
    ], nextCursor: null });
  }
  const firstFilePage = await fetch(`${baseUrl}/example/files/export?limit=1`, { headers: headers(seedB) });
  assert.equal(firstFilePage.status, 200);
  const firstFileBody = await firstFilePage.json() as { items: unknown[]; nextCursor: string | null };
  assert.deepEqual(firstFileBody.items, [
    { id: `private-file-${configPrefix}`, fileName: 'private-b.txt', mediaType: 'text/plain', byteSize: 12 },
  ]);
  assert.equal(firstFileBody.nextCursor, `private-file-${configPrefix}`);
  assert.ok(firstFileBody.nextCursor);
  const secondFilePage = await fetch(`${baseUrl}/example/files?limit=1&cursor=${encodeURIComponent(firstFileBody.nextCursor)}`,
    { headers: headers(seedB) });
  assert.deepEqual(await secondFilePage.json(), {
    items: [{ id: 'shared-file', fileName: 'tenant-b.txt', mediaType: 'text/plain', byteSize: 11 }], nextCursor: null,
  });

  const privateFile = `private-file-${configPrefix}`;
  const [foreignFileResponse, missingFileResponse] = await Promise.all([
    fetch(`${baseUrl}/example/files/${encodeURIComponent(privateFile)}`, { headers: headers(seedA) }),
    fetch(`${baseUrl}/example/files/${encodeURIComponent('never-created-file')}`, { headers: headers(seedA) }),
  ]);
  assert.equal(foreignFileResponse.status, 404);
  assert.equal(missingFileResponse.status, 404);
  const [foreignFileBody, missingFileBody] = await Promise.all([foreignFileResponse.json(), missingFileResponse.json()]);
  assert.deepEqual(publicErrorContract(foreignFileBody), publicErrorContract(missingFileBody));
  assert.equal(JSON.stringify(foreignFileBody).includes('opaque-storage'), false);
  const noFileGrant = await fetch(`${baseUrl}/example/files`, { headers: headers(seedWithoutGrant) });
  assert.equal(noFileGrant.status, 403);
});

function publicErrorContract(body: unknown): unknown {
  if (typeof body !== 'object' || body === null) return body;
  const value = body as Record<string, unknown>;
  return { code: value['code'], message: value['message'], retryable: value['retryable'] };
}

test('effective config HTTP route reports nearest source and CLEAR stops lower-level inheritance', async () => {
  const headers = { authorization: `Bearer ${seedA.credential}`, 'x-tenant-id': seedA.tenantId };
  const url = `${baseUrl}/api/v1/tenants/${encodeURIComponent(seedA.tenantId)}/effective-configs`;
  const readBanner = async () => {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    const body = await response.json() as { items: Array<Record<string, unknown>> };
    const item = body.items.find(value => value['namespace'] === 'app' && value['key'] === 'banner');
    assert.ok(item);
    return item;
  };
  assert.deepEqual(await readBanner().then(value => [value['value'], value['sourceTenantId'], value['inheritancePath']]),
    ['child', seedA.tenantId, [seedA.tenantId]]);
  await pool.query('UPDATE foundation.config_node SET state=\'DELETED\',version=version+1 WHERE id=$1', [`${configPrefix}-child-value`]);
  assert.deepEqual(await readBanner().then(value => [value['value'], value['sourceTenantId'], value['inheritancePath']]),
    ['parent', configParentId, [seedA.tenantId, configParentId]]);
  await pool.query('UPDATE foundation.config_node SET setting=$1::jsonb,version=version+1 WHERE id=$2',
    [JSON.stringify({ mode: 'CLEAR' }), `${configPrefix}-parent-value`]);
  const cleared = await readBanner();
  assert.equal(cleared['mode'], 'CLEAR');
  assert.equal(cleared['sourceTenantId'], configParentId);
  assert.equal('value' in cleared, false);
  await pool.query('UPDATE foundation.config_node SET state=\'DELETED\',version=version+1 WHERE id=$1', [`${configPrefix}-parent-value`]);
  assert.deepEqual(await readBanner().then(value => [value['value'], value['sourceTenantId'], value['inheritancePath']]),
    ['grandparent', configGrandId, [seedA.tenantId, configParentId, configGrandId]]);
  await pool.query('UPDATE foundation.config_node SET state=\'DELETED\',version=version+1 WHERE id=$1', [`${configPrefix}-grand-value`]);
  assert.deepEqual(await readBanner().then(value => [value['value'], value['sourceScope'], value['inheritancePath']]),
    ['platform', 'PLATFORM', [seedA.tenantId, configParentId, configGrandId]]);
});

\n