import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';
import test from 'node:test';
import { PgTenantMoveApiService } from '@ts-foundation/tenant-postgres';

register();
const { createE2EApplication } = await import('../e2e-host/application.ts');

test('E2E host runtime composes tenant move as the public PostgreSQL facade', () => {
  const pool = {
    async query() { throw new Error('test must not access PostgreSQL'); },
    async connect() { throw new Error('test must not access PostgreSQL'); },
  };
  const app = createE2EApplication(pool, {
    subjectId: 'e2e-public-boundary-subject', initialTenantId: 'e2e-public-boundary-tenant', provisioningModuleId: 'e2e-public-boundary-module',
    secretRefs: { CONFIG: 'config-ref', DATA_SOURCE: 'datasource-ref', THIRD_PARTY_MAPPING: 'mapping-ref' },
  });

  assert.ok(app.services.moves instanceof PgTenantMoveApiService);
  assert.equal(typeof app.services.moves.preview, 'function');
  assert.equal(typeof app.services.moves.execute, 'function');
});
