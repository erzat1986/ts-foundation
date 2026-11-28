import assert from 'node:assert/strict';
import test from 'node:test';
import { TenantMovePlanHasher } from '../../packages/tenant-postgres/src/tenant-move-plan-hasher.js';

test('PostgreSQL adapter hashes the versioned canonical plan with SHA-256 hex', async () => {
  const hasher = new TenantMovePlanHasher();
  assert.equal(await hasher.hash('tenant-move-plan:v1\n{"x":1}'), '40c0f643940741b59b7a84f5065a3a6a64ef8c3584fa7a8a977f6fb386490f59');
  assert.notEqual(await hasher.hash('tenant-move-plan:v2\n{"x":1}'), await hasher.hash('tenant-move-plan:v1\n{"x":1}'));
  await assert.rejects(hasher.hash('tenant-move-plan:v3\n{"x":1}'), /Unsupported tenant move plan encoding/);
});
