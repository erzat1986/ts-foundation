import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '@ts-foundation/tenant-core';
import { gateExampleHandlers } from '../../examples/nest-postgres/src/handler-capabilities.js';

test('example rejects purge and migration start operations until real providers are configured', async () => {
  let purgeCalls = 0;
  let migrationCalls = 0;
  const handlers = gateExampleHandlers({
    post_api_v1_tenants_tenantId_purge_previews: async () => { purgeCalls++; return { status: 200, body: {} }; },
    post_api_v1_tenants_tenantId_purge_jobs: async () => { purgeCalls++; return { status: 202, body: {} }; },
    get_api_v1_tenants_tenantId_isolation_migrations: async () => ({ status: 200, body: {} }),
    post_api_v1_tenants_tenantId_isolation_migrations: async () => { migrationCalls++; return { status: 202, body: {} }; },
  } as never, { purge: false, isolationMigration: false });

  for (const operationId of [
    'post_api_v1_tenants_tenantId_purge_previews',
    'post_api_v1_tenants_tenantId_purge_jobs',
    'post_api_v1_tenants_tenantId_isolation_migrations',
  ] as const) {
    await assert.rejects(handlers[operationId]({} as never), error => error instanceof TenantError && error.code === 'CONFLICT');
  }
  assert.equal(purgeCalls, 0);
  assert.equal(migrationCalls, 0);
  assert.deepEqual(await handlers.get_api_v1_tenants_tenantId_isolation_migrations({} as never), { status: 200, body: {} });
});
