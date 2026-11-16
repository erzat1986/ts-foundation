import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/index.js';
test('domain errors map to a safe failure with the entry-point request ID', () => {
  const error = new TenantError('INVALID_PARENT_STATE');
  assert.equal(error.code, 'INVALID_PARENT_STATE');
  assert.deepEqual(error.toFailure('request-1'), { code: 'INVALID_PARENT_STATE', requestId: 'request-1', retryable: false });
  assert.equal(new TenantError('RETRYABLE_CONFLICT').toFailure('request-2').retryable, true);
  assert.throws(() => error.toFailure(''));
});
