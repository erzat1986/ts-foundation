import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveThirdMappingEffective, resolveThirdMappingExact } from '../../packages/tenant-core/src/policies/third-mapping.js';

const active = (tenantId: string, externalTenantId: string) => ({
  id: `mapping-${tenantId}`, tenantId, systemCode: 'billing', systemName: 'Billing', parameterName: 'tenant',
  externalTenantId, externalTenantCode: `code-${tenantId}`, externalTenantName: `name-${tenantId}`,
  secretConfigured: false, state: 'ACTIVE' as const, version: 1,
});

test('exact third-party mapping only returns the requested tenant mapping and its source', () => {
  const exact = active('tenant-child', 'external-child');
  const resolved = resolveThirdMappingExact({ tenantId: 'tenant-child', systemCode: 'billing', candidates: [exact, active('tenant-parent', 'external-parent')] });
  assert.equal(resolved?.sourceTenantId, 'tenant-child');
  assert.equal(resolved?.mapping.externalTenantId, 'external-child');
  assert.equal(resolveThirdMappingExact({ tenantId: 'tenant-child', systemCode: 'missing', candidates: [exact] }), null);
});

test('effective mapping resolves the nearest active ancestor in explicit target-to-root order', () => {
  const resolved = resolveThirdMappingEffective({
    tenantId: 'tenant-child', tenantLineage: ['tenant-child', 'tenant-parent', 'tenant-root'], systemCode: 'billing',
    candidates: [active('tenant-root', 'external-root'), active('tenant-parent', 'external-parent')],
  });
  assert.equal(resolved?.sourceTenantId, 'tenant-parent');
  assert.equal(resolved?.mapping.externalTenantId, 'external-parent');
  const own = resolveThirdMappingEffective({
    tenantId: 'tenant-child', tenantLineage: ['tenant-child', 'tenant-parent'], systemCode: 'billing',
    candidates: [active('tenant-parent', 'external-parent'), active('tenant-child', 'external-child')],
  });
  assert.equal(own?.sourceTenantId, 'tenant-child');
});

test('effective mapping ignores inactive and unrelated records and returns null when no ancestor matches', () => {
  const inactive = { ...active('tenant-parent', 'disabled'), state: 'INACTIVE' as const };
  assert.equal(resolveThirdMappingEffective({
    tenantId: 'tenant-child', tenantLineage: ['tenant-child', 'tenant-parent'], systemCode: 'billing',
    candidates: [inactive, active('tenant-foreign', 'foreign'), { ...active('tenant-parent', 'unrelated'), systemCode: 'other-system' }],
  }), null);
});

test('invalid lineages and duplicate active mappings fail closed', () => {
  const candidates = [active('tenant-child', 'first')];
  for (const tenantLineage of [[], ['tenant-parent', 'tenant-child'], ['tenant-child', 'tenant-child'], ['tenant-child', '']]) {
    assert.throws(() => resolveThirdMappingEffective({ tenantId: 'tenant-child', tenantLineage, systemCode: 'billing', candidates }), /INVALID_INPUT/);
  }
  assert.throws(() => resolveThirdMappingExact({ tenantId: 'tenant-child', systemCode: 'billing', candidates: [candidates[0]!, { ...candidates[0]!, id: 'duplicate' }] }), /INVALID_TREE/);
  assert.throws(() => resolveThirdMappingEffective({ tenantId: 'tenant-child', tenantLineage: Array(65).fill('tenant-a'), systemCode: 'billing', candidates: [] }), /MAX_DEPTH/);
});

test('hostile runtime objects fail with the stable invalid-input error', () => {
  const input = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('proxy trap'); } });
  assert.throws(() => Reflect.apply(resolveThirdMappingExact, undefined, [input]), /INVALID_INPUT/);
  const candidates = new Proxy([active('tenant-child', 'external')], { getOwnPropertyDescriptor() { throw new Error('proxy trap'); } });
  assert.throws(() => resolveThirdMappingExact({ tenantId: 'tenant-child', systemCode: 'billing', candidates }), /INVALID_INPUT/);
  const lineage = new Proxy(['tenant-child'], { getOwnPropertyDescriptor() { throw new Error('proxy trap'); } });
  assert.throws(() => resolveThirdMappingEffective({ tenantId: 'tenant-child', systemCode: 'billing', candidates: [], tenantLineage: lineage }), /INVALID_INPUT/);
});

test('resolved mappings never include secret values or secret references', () => {
  const candidate = { ...active('tenant-child', 'external-child'), thirdTenantSecret: 'never-return', secretRef: 'secret://hidden' };
  const result = resolveThirdMappingExact({ tenantId: 'tenant-child', systemCode: 'billing', candidates: [candidate] });
  assert.ok(result);
  assert.equal('thirdTenantSecret' in result.mapping, false);
  assert.equal('secretRef' in result.mapping, false);
});

test('resolved mappings preserve safe description and secret-presence metadata', () => {
  const candidate = { ...active('tenant-child', 'external-child'), description: 'Production account', secretConfigured: true };
  const result = resolveThirdMappingExact({ tenantId: 'tenant-child', systemCode: 'billing', candidates: [candidate] });
  assert.equal(result?.mapping.description, 'Production account');
  assert.equal(result?.mapping.secretConfigured, true);
  assert.throws(() => resolveThirdMappingExact({ tenantId: 'tenant-child', systemCode: 'billing',
    candidates: [{ ...candidate, secretConfigured: 'true' } as never] }), /INVALID_TREE/);
});

test('effective resolution rejects ACTIVE mappings without an external identity or known credential state', () => {
  const candidate = active('tenant-child', 'external-child');
  const withoutExternalId = Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== 'externalTenantId'));
  const withoutCredentialState = Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== 'secretConfigured'));
  for (const malformed of [withoutExternalId, withoutCredentialState]) {
    assert.throws(() => resolveThirdMappingExact({ tenantId: 'tenant-child', systemCode: 'billing', candidates: [malformed as never] }),
      (error: unknown) => error instanceof Error && error.message.includes('INVALID_TREE'));
  }
});
