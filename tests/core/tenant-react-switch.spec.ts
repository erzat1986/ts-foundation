import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTenantSwitch, type TenantSwitchState } from '../../packages/tenant-react/src/tenant-switch-guard.js';

test('tenant switch reserves synchronously and coalesces the same target', async () => {
  const state: TenantSwitchState = { current: null };
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = runTenantSwitch(state, 'tenant-a', async () => { entered(); await gate; return true; });
  await started;

  assert.equal(state.current?.tenantId, 'tenant-a');
  assert.equal(runTenantSwitch(state, 'tenant-a', async () => false), first);
  await assert.rejects(runTenantSwitch(state, 'tenant-b', async () => true), /TENANT_SWITCH_IN_PROGRESS/);
  release();
  assert.equal(await first, true);
  assert.equal(state.current, null);
});

test('tenant switch releases its reservation after authorization failure', async () => {
  const state: TenantSwitchState = { current: null };
  await assert.rejects(runTenantSwitch(state, 'tenant-a', async () => { throw new Error('TENANT_NOT_IN_DIRECTORY'); }), /TENANT_NOT_IN_DIRECTORY/);
  assert.equal(state.current, null);
  assert.equal(await runTenantSwitch(state, 'tenant-b', async () => true), true);
});
