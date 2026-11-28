import assert from 'node:assert/strict';
import test from 'node:test';
import { createTenantE2EFixtures, tenantE2EFixtureEnvironment, tenantE2EFixtureKeys, tenantE2ENonSecretKeys } from './manifest.js';

test('fixture manifest has a unique non-empty value for every declared key', () => {
  const fixtures = createTenantE2EFixtures('run-12345678');
  const values = tenantE2EFixtureKeys.map(key => fixtures[key]);
  assert.equal(Object.keys(fixtures).length, tenantE2EFixtureKeys.length);
  assert.ok(values.every(value => value.trim().length > 0));
  assert.equal(new Set(values).size, values.length);
});

test('move fixtures are isolated and the focus-only E10 tenant is independent', () => {
  const fixtures = createTenantE2EFixtures('run-12345678');
  const movedTenants = [fixtures.MOVE_TENANT_ID, fixtures.E10_MOVE_TENANT_ID];
  const destinations = [fixtures.MOVE_TARGET_PARENT_ID, fixtures.E10_MOVE_TARGET_PARENT_ID];
  assert.equal(new Set(movedTenants).size, movedTenants.length);
  assert.equal(new Set(destinations).size, destinations.length);
  assert.equal(new Set([...movedTenants, ...destinations]).size, 4);
});

test('the secret canary is classified as public test data and environment names are namespaced', () => {
  const fixtures = createTenantE2EFixtures('run-12345678');
  const environment = tenantE2EFixtureEnvironment(fixtures);
  assert.deepEqual(tenantE2ENonSecretKeys, ['SECRET_CANARY']);
  assert.equal(environment['TENANT_E2E_SECRET_CANARY'], fixtures.SECRET_CANARY);
  assert.equal(Object.keys(environment).length, tenantE2EFixtureKeys.length);
  assert.ok(Object.keys(environment).every(key => key.startsWith('TENANT_E2E_')));
});

test('manifest rejects run identifiers that could inject arbitrary environment data', () => {
  assert.throws(() => createTenantE2EFixtures('run\nTOKEN=bad'), /TENANT_E2E_RUN_ID_INVALID/);
});
