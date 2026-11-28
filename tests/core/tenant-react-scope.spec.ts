import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tenantRouteMatchesScope } from '../../packages/tenant-react/src/route-scope.js';

test('tenant scoped route stays unrendered until the host session matches the route tenant', () => {
  assert.equal(tenantRouteMatchesScope(undefined, 'tenant-current'), true);
  assert.equal(tenantRouteMatchesScope('tenant-current', 'tenant-current'), true);
  assert.equal(tenantRouteMatchesScope('tenant-target', 'tenant-current'), false);
});
