import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculateSubtreeMoveClosureDelta, MAX_TENANT_MOVE_CANDIDATE_EDGES, MAX_TENANT_MOVE_NODES } from '../../packages/tenant-core/src/policies/move-subtree.js';

test('T12 move changes only external closure edges and recalculates depths', () => {
  const delta = calculateSubtreeMoveClosureDelta({
    sourceId: 'a1',
    newParentId: 'b',
    oldParentAncestors: [{ id: 'a', parentId: 'root' }, { id: 'root', parentId: null }],
    newParentAncestors: [{ id: 'b', parentId: 'root' }, { id: 'root', parentId: null }],
    subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }, { id: 'a2', parentId: 'a1', relativeDepth: 1 }],
    maxDepth: 8,
  });
  assert.deepEqual(delta, {
    remove: [
      { ancestorId: 'a', descendantId: 'a1', depth: 1 },
      { ancestorId: 'a', descendantId: 'a2', depth: 2 },
    ],
    add: [
      { ancestorId: 'b', descendantId: 'a1', depth: 1 },
      { ancestorId: 'b', descendantId: 'a2', depth: 2 },
    ],
  });
});

test('T12 rejects moving under itself or a descendant', () => {
  assert.throws(() => calculateSubtreeMoveClosureDelta({
    sourceId: 'a1', newParentId: 'a2', oldParentAncestors: [{ id: 'a', parentId: 'root' }, { id: 'root', parentId: null }],
    newParentAncestors: [{ id: 'a2', parentId: 'a1' }, { id: 'a1', parentId: 'a' }, { id: 'a', parentId: 'root' }, { id: 'root', parentId: null }],
    subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }, { id: 'a2', parentId: 'a1', relativeDepth: 1 }], maxDepth: 8,
  }), /INVALID_TREE/);
});

test('T12 rejects malformed subtree depth and moves exceeding max depth', () => {
  const input = {
    sourceId: 'a1', newParentId: 'b', oldParentAncestors: [{ id: 'a', parentId: 'root' }, { id: 'root', parentId: null }],
    newParentAncestors: [{ id: 'b', parentId: 'root' }, { id: 'root', parentId: null }],
    subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }, { id: 'a2', parentId: 'a1', relativeDepth: 2 }], maxDepth: 8,
  } as const;
  assert.throws(() => calculateSubtreeMoveClosureDelta(input), /INVALID_TREE/);
  assert.throws(() => calculateSubtreeMoveClosureDelta({ ...input, maxDepth: 2, subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }, { id: 'a2', parentId: 'a1', relativeDepth: 1 }] }), /MAX_DEPTH/);
});

test('T12 accepts a move whose resulting subtree depth is exactly maxDepth', () => {
  const delta = calculateSubtreeMoveClosureDelta({
    sourceId: 'source', newParentId: 'root', oldParentAncestors: [{ id: 'old-parent', parentId: null }],
    newParentAncestors: [{ id: 'root', parentId: null }], subtree: [{ id: 'source', parentId: 'old-parent', relativeDepth: 0 }], maxDepth: 2,
  });
  assert.deepEqual(delta.add, [{ ancestorId: 'root', descendantId: 'source', depth: 1 }]);
});

test('T12 rejects a descendant that would exceed maxDepth after moving the subtree', () => {
  assert.throws(() => calculateSubtreeMoveClosureDelta({
    sourceId: 'source', newParentId: 'root', oldParentAncestors: [{ id: 'old-parent', parentId: null }],
    newParentAncestors: [{ id: 'root', parentId: null }],
    subtree: [{ id: 'source', parentId: 'old-parent', relativeDepth: 0 }, { id: 'child', parentId: 'source', relativeDepth: 1 }], maxDepth: 2,
  }), /MAX_DEPTH/);
});

test('T12 rejects nodes whose claimed parent does not connect them to the source subtree', () => {
  assert.throws(() => calculateSubtreeMoveClosureDelta({
    sourceId: 'a1', newParentId: 'b', oldParentAncestors: [{ id: 'a', parentId: 'root' }, { id: 'root', parentId: null }], newParentAncestors: [{ id: 'b', parentId: null }],
    subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }, { id: 'unrelated', parentId: 'other', relativeDepth: 1 }], maxDepth: 8,
  }), /INVALID_TREE/);
});

test('T12 rejects a second root with its own descendants inside a claimed subtree', () => {
  assert.throws(() => calculateSubtreeMoveClosureDelta({
    sourceId: 'source', newParentId: 'target', oldParentAncestors: [{ id: 'old', parentId: null }],
    newParentAncestors: [{ id: 'target', parentId: null }], maxDepth: 8,
    subtree: [{ id: 'source', parentId: 'old', relativeDepth: 0 },
      { id: 'other-root', parentId: null, relativeDepth: 0 },
      { id: 'other-child', parentId: 'other-root', relativeDepth: 1 }],
  }), /INVALID_TREE/);
});

test('T12 rejects disconnected ancestor chains and accepts a subtree result whose rows are unordered', () => {
  const valid = {
    sourceId: 'a1', newParentId: 'b', oldParentAncestors: [{ id: 'a', parentId: 'root' }, { id: 'root', parentId: null }],
    newParentAncestors: [{ id: 'b', parentId: null }],
    subtree: [{ id: 'a2', parentId: 'a1', relativeDepth: 1 }, { id: 'a1', parentId: 'a', relativeDepth: 0 }], maxDepth: 8,
  } as const;
  assert.deepEqual(calculateSubtreeMoveClosureDelta(valid).add, [{ ancestorId: 'b', descendantId: 'a1', depth: 1 }, { ancestorId: 'b', descendantId: 'a2', depth: 2 }]);
  assert.throws(() => calculateSubtreeMoveClosureDelta({ ...valid,
    oldParentAncestors: [{ id: 'a', parentId: 'wrong-root' }, { id: 'root', parentId: null }] }), /INVALID_TREE/);
});

test('T12 rejects an unrelated internally linked component even when its depths are contiguous', () => {
  const valid = { sourceId: 'a1', newParentId: 'b', oldParentAncestors: [{ id: 'a', parentId: null }],
    newParentAncestors: [{ id: 'b', parentId: null }],
    subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }], maxDepth: 8 };
  assert.throws(() => calculateSubtreeMoveClosureDelta({ ...valid, subtree: [
    ...valid.subtree,
    { id: 'other-root', parentId: 'outside', relativeDepth: 0 },
    { id: 'other-child', parentId: 'other-root', relativeDepth: 1 },
  ] }), /INVALID_TREE/);
});

test('T12 bounds closure edge expansion before materializing a large plan', () => {
  assert.throws(() => calculateSubtreeMoveClosureDelta({ sourceId: 'a1', newParentId: 'b',
    oldParentAncestors: [{ id: 'a', parentId: null }], newParentAncestors: [{ id: 'b', parentId: null }],
    subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }, { id: 'a2', parentId: 'a1', relativeDepth: 1 }],
    maxDepth: 8, maxCandidateEdges: 3 }), /MOVE_LIMIT_EXCEEDED/);
  assert.throws(() => calculateSubtreeMoveClosureDelta({ sourceId: 'a1', newParentId: 'b',
    oldParentAncestors: [{ id: 'a', parentId: null }], newParentAncestors: [{ id: 'b', parentId: null }],
    subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }], maxDepth: 8,
    maxCandidateEdges: MAX_TENANT_MOVE_CANDIDATE_EDGES + 1 }), /INVALID_TREE/);
});

test('T12 rejects a moved subtree above the configured node limit before building closure edges', () => {
  const subtree = [
    { id: 'source', parentId: 'old-parent', relativeDepth: 0 },
    ...Array.from({ length: MAX_TENANT_MOVE_NODES }, (_, index) => ({ id: `child-${index}`, parentId: 'source', relativeDepth: 1 })),
  ];
  assert.throws(() => calculateSubtreeMoveClosureDelta({ sourceId: 'source', newParentId: 'target',
    oldParentAncestors: [{ id: 'old-parent', parentId: null }], newParentAncestors: [{ id: 'target', parentId: null }],
    subtree, maxDepth: 64 }), /MOVE_LIMIT_EXCEEDED/);
});

test('T12 closure deltas sort IDs using locale-independent code-unit order', () => {
  const delta = calculateSubtreeMoveClosureDelta({ sourceId: 'source', newParentId: 'target',
    oldParentAncestors: [{ id: 'Z-old', parentId: null }], newParentAncestors: [{ id: 'target', parentId: null }],
    subtree: [{ id: 'source', parentId: 'Z-old', relativeDepth: 0 }, { id: 'a-node', parentId: 'source', relativeDepth: 1 },
      { id: 'Z-node', parentId: 'source', relativeDepth: 1 }], maxDepth: 64 });
  assert.deepEqual(delta.remove.map(edge => edge.descendantId), ['Z-node', 'a-node', 'source']);
});

test('T12 malformed runtime nodes and ancestors return a domain tree error', () => {
  const valid = { sourceId: 'a1', newParentId: 'b', oldParentAncestors: [{ id: 'a', parentId: null }],
    newParentAncestors: [{ id: 'b', parentId: null }], subtree: [{ id: 'a1', parentId: 'a', relativeDepth: 0 }], maxDepth: 8 };
  assert.throws(() => calculateSubtreeMoveClosureDelta({ ...valid, subtree: [null] } as never), /INVALID_TREE/);
  assert.throws(() => calculateSubtreeMoveClosureDelta({ ...valid, newParentAncestors: [null] } as never), /INVALID_TREE/);
});
