import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHiddenByCollapsedAncestor } from '../../packages/tenant-react/src/tree-visibility.js';

test('tree collapse follows ancestor relationships loaded on earlier cursor pages', () => {
  const parentIds = new Map([
    ['parent', 'root'],
    ['root', undefined],
  ]);

  assert.equal(isHiddenByCollapsedAncestor('parent', new Set(['root']), parentIds), true);
});

test('tree collapse leaves rows visible when no loaded ancestor is collapsed', () => {
  const parentIds = new Map([
    ['parent', 'root'],
    ['root', undefined],
  ]);

  assert.equal(isHiddenByCollapsedAncestor('parent', new Set(), parentIds), false);
});
