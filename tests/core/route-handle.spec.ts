import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueRouteHandle, releaseRouteHandle, requireRouteHandle } from '../../packages/tenant-postgres/src/route-handle.js';

test('a route handle is usable only by its live permit and matching route version', () => {
  const lease = new AbortController();
  const other = new AbortController();
  const route = { routeId: 'route-a', tenantId: 'tenant-a', sourceId: 'source-a',
    version: 3, matchedRule: 'EXACT' } as const;
  const permit = { effectId: 'permit-a', signal: lease.signal };
  const handle = issueRouteHandle(permit, route);
  assert.deepEqual(requireRouteHandle(permit, handle, 'tenant-a', 3), route);
  assert.throws(() => requireRouteHandle(permit, { ...handle }, 'tenant-a', 3), /INVALID_LEASE/);
  for (const malformed of [null, undefined, 0, 'route-a']) {
    assert.throws(() => requireRouteHandle(permit, malformed as never, 'tenant-a', 3), /INVALID_LEASE/);
  }
  assert.throws(() => requireRouteHandle({ effectId: 'permit-a', signal: other.signal }, handle, 'tenant-a', 3), /INVALID_LEASE/);
  assert.throws(() => requireRouteHandle(permit, handle, 'tenant-b', 3), /FORBIDDEN/);
  assert.throws(() => requireRouteHandle(permit, handle, 'tenant-a', 4), /VERSION_CONFLICT/);
  const released = issueRouteHandle(permit, route);
  releaseRouteHandle(released);
  assert.throws(() => requireRouteHandle(permit, released, 'tenant-a', 3), /INVALID_LEASE/);
  lease.abort();
  assert.throws(() => requireRouteHandle(permit, handle, 'tenant-a', 3), /INVALID_LEASE/);
});
