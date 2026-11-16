import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertGrantAuthority, hasBusinessGrant } from '../../packages/tenant-core/src/policies/authorization.js';
const now = Date.parse('2026-01-01T00:00:00Z');
const grant = { id: 'g', subjectId: 'reader', targetTenantId: 'A', resource: 'reports', actions: ['read'], includeDescendants: false, validFrom: '2025-12-31T00:00:00Z', expiresAt: '2026-01-02T00:00:00Z', state: 'ACTIVE' as const, version: 1 };
const scope = { targetTenantId: 'A', resource: 'reports', action: 'read' };
const authority = { allowedTargets: ['A'], resourceActions: { reports: ['read'] }, includeDescendants: false, maxExpiresAt: '2026-01-02T00:00:00Z', allowSelfGrant: false };
test('management status alone grants no business access; subject/resource/action are exact', () => {
  assert.equal(hasBusinessGrant([], 'reader', scope, [], now), false);
  assert.equal(hasBusinessGrant([grant], 'reader', scope, [], now), true);
  for (const changed of [{ ...scope, resource: 'customers' }, { ...scope, action: 'write' }, { ...scope, targetTenantId: 'AA' }]) assert.equal(hasBusinessGrant([grant], 'reader', changed, [], now), false);
  assert.equal(hasBusinessGrant([grant], 'another', scope, [], now), false);
});
test('descendants are explicit and evaluated against current ancestors; expiry boundary rejects', () => {
  const childScope = { ...scope, targetTenantId: 'A1' };
  assert.equal(hasBusinessGrant([grant], 'reader', childScope, ['A'], now), false);
  assert.equal(hasBusinessGrant([{ ...grant, includeDescendants: true }], 'reader', childScope, ['A'], now), true);
  assert.equal(hasBusinessGrant([{ ...grant, includeDescendants: true }], 'reader', childScope, ['B'], now), false);
  assert.equal(hasBusinessGrant([grant], 'reader', scope, [], Date.parse(grant.expiresAt)), false);
  assert.equal(hasBusinessGrant([{ ...grant, state: 'REVOKED' }], 'reader', scope, [], now), false);
});
test('issuer cannot expand target, action, descendants, expiry or self-grant', () => {
  assert.doesNotThrow(() => assertGrantAuthority('issuer', grant, authority, now));
  for (const patch of [{ targetTenantId: 'B' }, { actions: ['write'] }, { includeDescendants: true }, { expiresAt: '2026-01-03T00:00:00Z' }, { subjectId: 'issuer' }, { actions: ['*'] }]) assert.throws(() => assertGrantAuthority('issuer', { ...grant, ...patch }, authority, now));
});

test('issuer authority cannot introduce whitespace-padded action identifiers', () => {
  assert.throws(() => assertGrantAuthority('issuer', { ...grant, actions: [' read '] }, { ...authority, resourceActions: { reports: [' read '] } }, now), /FORBIDDEN/);
});

test('non-string runtime action elements reject with a domain error', () => {
  for (const action of [1, true, {}, null]) {
    assert.throws(() => assertGrantAuthority('issuer', { ...grant, actions: [action] as unknown as string[] }, authority, now), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'FORBIDDEN');
  }
});
