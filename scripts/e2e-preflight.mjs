import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { tenantE2EFixtureKeys } from '../tests/e2e-host/manifest.ts';

const mode = process.env['TENANT_E2E_MODE'] ?? 'external';
const baseUrl = process.env['TENANT_E2E_BASE_URL'];
const statePath = process.env['TENANT_E2E_STORAGE_STATE'];
const missing = tenantE2EFixtureKeys
  .filter(name => !process.env[`TENANT_E2E_${name}`]?.trim())
  .map(name => `TENANT_E2E_${name}`);
if (mode !== 'local' && mode !== 'external') throw new Error('TENANT_E2E_MODE must be local or external');
if (!baseUrl?.trim()) missing.unshift('TENANT_E2E_BASE_URL');
if (!statePath?.trim()) missing.unshift('TENANT_E2E_STORAGE_STATE');
if (mode === 'external' && !process.env['TENANT_E2E_SEED_MANIFEST']?.trim()) missing.unshift('TENANT_E2E_SEED_MANIFEST');
if (missing.length) throw new Error(`Missing real-host E2E configuration: ${missing.join(', ')}`);

const parsedBase = new URL(baseUrl);
if (!['http:', 'https:'].includes(parsedBase.protocol) || parsedBase.username || parsedBase.password) {
  throw new Error('TENANT_E2E_BASE_URL must be an HTTP(S) URL without embedded credentials');
}

const resolvedState = isAbsolute(statePath) ? statePath : resolve(process.cwd(), statePath);
let storageState;
try {
  storageState = JSON.parse(readFileSync(resolvedState, 'utf8'));
} catch {
  throw new Error('TENANT_E2E_STORAGE_STATE must point to a readable Playwright storage-state JSON file');
}
if (!storageState || !Array.isArray(storageState.cookies) || !Array.isArray(storageState.origins)) {
  throw new Error('TENANT_E2E_STORAGE_STATE is not a Playwright storage-state document');
}

const baseOrigin = parsedBase.origin;
const baseHostname = parsedBase.hostname.toLowerCase();
const cookieMatchesBase = storageState.cookies.filter(cookie => {
  if (!cookie || typeof cookie.domain !== 'string') return false;
  const domain = cookie.domain.toLowerCase().replace(/^\./, '').replace(/\.$/, '');
  return Boolean(domain) && (baseHostname === domain || baseHostname.endsWith(`.${domain}`));
});
const originMatchesBase = storageState.origins.filter(entry => {
  if (!entry || typeof entry.origin !== 'string') return false;
  try {
    const origin = new URL(entry.origin);
    return origin.origin === entry.origin && origin.origin === baseOrigin;
  } catch { return false; }
});
if (cookieMatchesBase.length + originMatchesBase.length === 0) {
  throw new Error('TENANT_E2E_STORAGE_STATE_HAS_NO_BASE_URL_ENTRY');
}
if (mode === 'external') {
  const manifestPath = process.env['TENANT_E2E_SEED_MANIFEST'];
  const resolvedManifest = isAbsolute(manifestPath) ? manifestPath : resolve(process.cwd(), manifestPath);
  let manifest;
  try { manifest = JSON.parse(readFileSync(resolvedManifest, 'utf8')); }
  catch { throw new Error('TENANT_E2E_SEED_MANIFEST must point to a readable JSON fixture manifest'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('TENANT_E2E_SEED_MANIFEST does not contain the complete fixture manifest');
  }
  const invalidFixtures = tenantE2EFixtureKeys.filter(key => {
    const manifestValue = manifest[key];
    const environmentValue = process.env[`TENANT_E2E_${key}`];
    return typeof manifestValue !== 'string'
      || !manifestValue.trim()
      || manifestValue !== environmentValue;
  });
  if (invalidFixtures.length) {
    throw new Error(`TENANT_E2E_SEED_MANIFEST has empty or mismatched fixtures: ${invalidFixtures.join(', ')}`);
  }
}
