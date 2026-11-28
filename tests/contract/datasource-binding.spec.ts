import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  datasourceBindingCreateSchema, datasourceBindingDisableSchema, datasourceBindingUpdateSchema, datasourceBindingViewSchema,
} from '../../packages/tenant-contracts/src/index.js';

const create = {
  tenantId: 'tenant-a', moduleId: 'module-a', alias: 'orders', sourceId: null,
  fallbackOrder: 'TENANT_FIRST', isDefault: false, buildState: null,
  poolPolicyOverride: { maxPoolSize: 100, minIdle: 2, connectionTimeoutMs: 10_000 },
};

test('datasource binding contracts accept scoped create, versioned update, disable and safe view', () => {
  assert.deepEqual(datasourceBindingCreateSchema.parse(create), create);
  assert.equal(datasourceBindingUpdateSchema.safeParse({ ...create, bindingId: 'binding-a', expectedVersion: 1 }).success, true);
  assert.equal(datasourceBindingDisableSchema.safeParse({ tenantId: 'tenant-a', bindingId: 'binding-a', expectedVersion: 1 }).success, true);
  assert.equal(datasourceBindingViewSchema.safeParse({ id: 'binding-a', ...create, state: 'ACTIVE', version: 1 }).success, true);
  assert.equal(datasourceBindingViewSchema.safeParse({ id: 'binding-a', ...create, state: 'ACTIVE', version: 1, matchedRule: 'TENANT_DEFAULT' }).success, true);
  assert.equal(datasourceBindingViewSchema.safeParse({ id: 'binding-a', ...create, state: 'ACTIVE', version: 1, matchedRule: 'GUESS' }).success, false);
});

test('datasource binding contracts reject secret/provider fields and require tenant-scoped identity', () => {
  for (const field of ['secret', 'secretRef', 'password', 'jdbcUrl', 'otherConfig']) {
    assert.equal(datasourceBindingCreateSchema.safeParse({ ...create, [field]: 'sensitive' }).success, false, `create rejects ${field}`);
    assert.equal(datasourceBindingViewSchema.safeParse({ id: 'binding-a', ...create, state: 'ACTIVE', version: 1, [field]: 'sensitive' }).success, false, `view rejects ${field}`);
  }
  assert.equal(datasourceBindingUpdateSchema.safeParse({ ...create, bindingId: 'binding-a' }).success, false);
  assert.equal(datasourceBindingDisableSchema.safeParse({ tenantId: 'tenant-a', bindingId: 'binding-a' }).success, false);
});

test('datasource binding buildState matches the signed 32-bit source field', () => {
  assert.equal(datasourceBindingCreateSchema.safeParse({ ...create, buildState: -2_147_483_648 }).success, true);
  assert.equal(datasourceBindingCreateSchema.safeParse({ ...create, buildState: 2_147_483_647 }).success, true);
  assert.equal(datasourceBindingCreateSchema.safeParse({ ...create, buildState: -2_147_483_649 }).success, false);
  assert.equal(datasourceBindingCreateSchema.safeParse({ ...create, buildState: 2_147_483_648 }).success, false);
});

test('datasource binding pool override enforces runtime bounds and cross-field limits', () => {
  for (const poolPolicyOverride of [
    { maxPoolSize: 1_001 }, { minIdle: 1_001 }, { maxLifetimeMs: 2_592_000_001 },
    { idleTimeoutMs: 2_592_000_001 }, { connectionTimeoutMs: 300_001 },
    { maxPoolSize: 2, minIdle: 3 }, { maxPoolSize: 0 }, { maxPoolSize: -1 },
  ]) {
    assert.equal(datasourceBindingCreateSchema.safeParse({ ...create, poolPolicyOverride }).success, false);
  }
  assert.equal(datasourceBindingCreateSchema.safeParse({ ...create, poolPolicyOverride: { maxPoolSize: 10, minIdle: 10, maxLifetimeMs: 2_592_000_000, idleTimeoutMs: 0, connectionTimeoutMs: 300_000 } }).success, true);
});
