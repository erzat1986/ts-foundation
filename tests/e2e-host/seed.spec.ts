import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createPgFixture } from '../pg/fixture.js';
import { seedTenantE2E } from './seed.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('seed creates isolated authorized tenants and proves the move, config, job, and purge preconditions', async () => {
  const seeded = await seedTenantE2E(fixture.pool);
  await seeded.verify();
  assert.equal(seeded.session.subjectId.startsWith('e2e-owner-'), true);
  assert.match(seeded.session.cookieValue, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(seeded.fixtures.GRANT_TENANT_ID, seeded.fixtures.GRANT_TARGET_ID,
    'grant body target must match the tenant-scoped API path');
  assert.notEqual(seeded.fixtures.MOVE_TENANT_ID, seeded.fixtures.E10_MOVE_TENANT_ID);
  assert.notEqual(seeded.fixtures.MOVE_TARGET_PARENT_ID, seeded.fixtures.E10_MOVE_TARGET_PARENT_ID);
  assert.equal(seeded.fixtures.SECRET_CANARY.includes('canary'), true);
});
