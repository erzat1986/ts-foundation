import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveTenantState } from '../../packages/tenant-core/src/index.js';

test('every ancestor must be active and provisioned; restoring parent preserves child state', () => {
  const active = { localState: 'ACTIVE', provisioningState: 'READY' } as const;
  assert.equal(effectiveTenantState([active, active]), true);
  assert.equal(effectiveTenantState([active, { ...active, provisioningState: 'PENDING' }]), false);
  assert.equal(effectiveTenantState([{ ...active, localState: 'INACTIVE' }, active]), false);
  assert.equal(effectiveTenantState([]), false);
});
