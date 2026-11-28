import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createTenantE2EFixtures, tenantE2EFixtureEnvironment } from '../e2e-host/manifest.ts';

const repository = resolve(import.meta.dirname, '../..');

function runPreflight(t, storageState) {
  const directory = mkdtempSync(join(tmpdir(), 'tenant-e2e-preflight-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const statePath = join(directory, 'storage-state.json');
  writeFileSync(statePath, JSON.stringify(storageState));
  const fixtureEnv = tenantE2EFixtureEnvironment(createTenantE2EFixtures('preflight-12345678'));
  const env = {
    ...process.env,
    TENANT_E2E_MODE: 'local',
    TENANT_E2E_BASE_URL: 'https://app.example.test',
    TENANT_E2E_STORAGE_STATE: statePath,
    ...fixtureEnv,
  };
  return spawnSync(process.execPath, ['scripts/e2e-preflight.mjs'], { cwd: repository, env, encoding: 'utf8' });
}

test('E2E preflight permits unrelated auth-provider origins but requires a base-host entry', t => {
  const accepted = runPreflight(t, {
    cookies: [
      { name: 'session', value: 'safe', domain: 'app.example.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
      { name: 'auth', value: 'provider', domain: 'login.identity.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    ],
    origins: [
      { origin: 'https://app.example.test', localStorage: [] },
      { origin: 'https://login.identity.test', localStorage: [] },
    ],
  });
  assert.equal(accepted.status, 0, accepted.stderr);

  const unrelatedOnly = runPreflight(t, {
    cookies: [{ name: 'auth', value: 'provider', domain: 'login.identity.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
    origins: [{ origin: 'https://login.identity.test', localStorage: [] }],
  });
  assert.match(unrelatedOnly.stderr, /TENANT_E2E_STORAGE_STATE_HAS_NO_BASE_URL_ENTRY/);
});
