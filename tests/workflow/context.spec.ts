import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory, assertTrustedContext, runWithTenantContext, currentTenantContext } from '../../packages/tenant-runtime-node/src/context.js';
const identity = { subjectId: 'user', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z' };
const factory = new TenantContextFactory({ async verify(credential) { if (credential !== 'verified-input') throw new Error('UNAUTHENTICATED'); return identity; } }, { async assertCanSelect(_identity, tenantId) { if (!['A','B'].includes(tenantId)) throw new Error('FORBIDDEN'); } });
test('context must be created after authentication and current tenant eligibility checks', async () => {
  await assert.rejects(factory.create('forged', 'A'), /UNAUTHENTICATED/);
  await assert.rejects(factory.create('verified-input', 'other'), /FORBIDDEN/);
  const ctx = await factory.create('verified-input', 'A');
  assert.doesNotThrow(() => assertTrustedContext(ctx));
  assert.throws(() => assertTrustedContext({ ...ctx }), /UNTRUSTED_CONTEXT/);
  assert.throws(() => assertTrustedContext(JSON.parse(JSON.stringify(ctx))), /UNTRUSTED_CONTEXT/);
});
test('context can represent a verified identity before tenant selection', async () => {
  const ctx = await factory.create('verified-input', null);
  assert.equal(ctx.selectedTenantId, null);
  assert.doesNotThrow(() => assertTrustedContext(ctx));
});
test('context rejects non-string tenant selections before authentication or eligibility checks', async () => {
  let identityChecks = 0;
  let eligibilityChecks = 0;
  const guardedFactory = new TenantContextFactory({ async verify() { identityChecks += 1; return identity; } }, {
    async assertCanSelect() { eligibilityChecks += 1; },
  });
  for (const selectedTenantId of [1, {}, ['A']]) {
    await assert.rejects(guardedFactory.create('verified-input', selectedTenantId as never), error =>
      error instanceof Error && 'code' in error && error.code === 'INVALID_INPUT');
  }
  assert.equal(identityChecks, 0);
  assert.equal(eligibilityChecks, 0);
});
test('concurrent tenant contexts and exception cleanup do not share state', async () => {
  const a = await factory.create('verified-input', 'A'); const b = await factory.create('verified-input', 'B');
  await Promise.all(Array.from({ length: 100 }, (_, i) => {
    const ctx = i % 2 ? a : b;
    return runWithTenantContext(ctx, async () => { await Promise.resolve(); assert.equal(currentTenantContext().selectedTenantId, ctx.selectedTenantId); });
  }));
  assert.throws(() => currentTenantContext(), /MISSING_CONTEXT/);
  assert.throws(() => runWithTenantContext(a, () => { throw new Error('injected'); }), /injected/);
  assert.throws(() => currentTenantContext(), /MISSING_CONTEXT/);
});
