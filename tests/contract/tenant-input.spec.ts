import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tenantCreateSchema, tenantPatchSchema, configValueSchema } from '../../packages/tenant-contracts/src/index.js';

test('tenant input rejects privileged and unknown fields', () => {
  assert.equal(tenantCreateSchema.safeParse({ name: 'Example', parentId: null, isolationMode: 'SHARED' }).success, true);
  for (const extra of [{ admin: true }, { treePath: 'forged' }, { localState: 'ACTIVE' }]) {
    assert.equal(tenantCreateSchema.safeParse({ name: 'Example', parentId: null, isolationMode: 'SHARED', ...extra }).success, false);
  }
});
test('metadata patch requires an optimistic version and cannot reparent', () => {
  assert.equal(tenantPatchSchema.safeParse({ name: 'Renamed', expectedVersion: 1 }).success, true);
  for (const body of [{ name: 'Renamed' }, { expectedVersion: 0 }, { expectedVersion: 1, parentId: 'other' }]) {
    assert.equal(tenantPatchSchema.safeParse(body).success, false);
  }
});
test('SET preserves valid empty JSON values; CLEAR cannot carry a value', () => {
  for (const value of ['', 0, false, null]) assert.equal(configValueSchema.safeParse({ mode: 'SET', value }).success, true);
  assert.equal(configValueSchema.safeParse({ mode: 'SET' }).success, false);
  assert.equal(configValueSchema.safeParse({ mode: 'CLEAR' }).success, true);
  assert.equal(configValueSchema.safeParse({ mode: 'CLEAR', value: null }).success, false);
});
