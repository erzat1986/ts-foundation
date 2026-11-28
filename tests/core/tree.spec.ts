import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { normalizeTenantApiError } from '../../packages/tenant-contracts/src/api-handler.js';
import { assertCreateUnder } from '../../packages/tenant-core/src/policies/tenant-tree.js';
test('T03 rejects self-parent, duplicate lineage and depth overflow', () => {
  assert.doesNotThrow(() => assertCreateUnder('new', ['root', 'parent'], 64));
  assert.throws(() => assertCreateUnder('self', ['self'], 64), error => {
    assert.ok(error instanceof TenantError);
    assert.equal(error.code, 'INVALID_TREE');
    assert.equal(normalizeTenantApiError(error, 'self-parent-request').status, 409);
    return true;
  });
  assert.throws(() => assertCreateUnder('new', ['parent', 'parent'], 64), /INVALID_TREE/);
  assert.throws(() => assertCreateUnder('new', ['root', 'parent'], 2), /MAX_DEPTH/);
});

test('T03 rejects malformed identifiers and ancestor collections as TenantError', () => {
  const invalidInput = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';
  assert.throws(() => assertCreateUnder({} as unknown as string, [], 64), invalidInput);
  assert.throws(() => assertCreateUnder('new', null as unknown as readonly string[], 64), invalidInput);
  assert.throws(() => assertCreateUnder('new', ['root', 1 as unknown as string], 64), invalidInput);
});
