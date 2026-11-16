import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertCreateUnder } from '../../packages/tenant-core/src/policies/tenant-tree.js';
test('T03 rejects self-parent, duplicate lineage and depth overflow', () => {
  assert.doesNotThrow(() => assertCreateUnder('new', ['root', 'parent'], 64));
  assert.throws(() => assertCreateUnder('self', ['self'], 64), /INVALID_TREE/);
  assert.throws(() => assertCreateUnder('new', ['parent', 'parent'], 64), /INVALID_TREE/);
  assert.throws(() => assertCreateUnder('new', ['root', 'parent'], 2), /MAX_DEPTH/);
});
