import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as tenantCore from '../../packages/tenant-core/src/index.js';

type MoveGrant = {
  readonly id: string;
  readonly subjectId: string;
  readonly targetTenantId: string;
  readonly resource: string;
  readonly actions: readonly string[];
  readonly includeDescendants: boolean;
  readonly validFrom: string;
  readonly expiresAt: string;
  readonly state: 'ACTIVE' | 'REVOKED';
  readonly version: number;
};
type MoveGrantDeltaInput = {
  readonly grants: readonly MoveGrant[];
  readonly movedTenantIds: readonly string[];
  readonly oldExternalAncestorIds: readonly string[];
  readonly newExternalAncestorIds: readonly string[];
  readonly now: number;
};
type MoveGrantDelta = {
  readonly added: readonly { grantId: string; subjectId: string; resource: string; action: string; movedTarget: string }[];
  readonly removed: readonly { grantId: string; subjectId: string; resource: string; action: string; movedTarget: string }[];
};

test('T39 classifies exact grant scope gained and lost by a subtree move', () => {
  const api = tenantCore as typeof tenantCore & {
    calculateMoveGrantDelta?: (input: MoveGrantDeltaInput) => MoveGrantDelta;
  };
  assert.equal(typeof api.calculateMoveGrantDelta, 'function', 'move grant delta policy is missing');

  const grants: MoveGrant[] = [
    { id: 'grant-add', subjectId: 'reader-new', targetTenantId: 'B', resource: 'reports', actions: ['read'], includeDescendants: true, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: 4 },
    { id: 'grant-remove', subjectId: 'reader-old', targetTenantId: 'A', resource: 'invoices', actions: ['read', 'export'], includeDescendants: true, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: 2 },
    { id: 'grant-exact', subjectId: 'reader-exact', targetTenantId: 'B', resource: 'reports', actions: ['read'], includeDescendants: false, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: 1 },
    { id: 'grant-revoked', subjectId: 'reader-revoked', targetTenantId: 'B', resource: 'reports', actions: ['read'], includeDescendants: true, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'REVOKED', version: 3 },
  ];

  assert.deepEqual(api.calculateMoveGrantDelta!({
    grants,
    movedTenantIds: ['A1', 'A11'],
    oldExternalAncestorIds: ['R', 'A'],
    newExternalAncestorIds: ['R', 'B'],
    now: Date.parse('2026-06-01T00:00:00.000Z'),
  }), {
    added: [
      { grantId: 'grant-add', subjectId: 'reader-new', resource: 'reports', action: 'read', movedTarget: 'A1' },
      { grantId: 'grant-add', subjectId: 'reader-new', resource: 'reports', action: 'read', movedTarget: 'A11' },
    ],
    removed: [
      { grantId: 'grant-remove', subjectId: 'reader-old', resource: 'invoices', action: 'export', movedTarget: 'A1' },
      { grantId: 'grant-remove', subjectId: 'reader-old', resource: 'invoices', action: 'export', movedTarget: 'A11' },
      { grantId: 'grant-remove', subjectId: 'reader-old', resource: 'invoices', action: 'read', movedTarget: 'A1' },
      { grantId: 'grant-remove', subjectId: 'reader-old', resource: 'invoices', action: 'read', movedTarget: 'A11' },
    ],
  });
});

test('T39 delta includes only grants effective at the supplied instant', () => {
  const api = tenantCore as typeof tenantCore & {
    calculateMoveGrantDelta?: (input: MoveGrantDeltaInput) => MoveGrantDelta;
  };
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const grants: MoveGrant[] = [
    { id: 'starts-now', subjectId: 's1', targetTenantId: 'B', resource: 'r', actions: ['read'], includeDescendants: true, validFrom: '2026-06-01T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z', state: 'ACTIVE', version: 1 },
    { id: 'starts-later', subjectId: 's2', targetTenantId: 'B', resource: 'r', actions: ['read'], includeDescendants: true, validFrom: '2026-06-01T00:00:00.001Z', expiresAt: '2026-07-01T00:00:00.000Z', state: 'ACTIVE', version: 1 },
    { id: 'expires-now', subjectId: 's3', targetTenantId: 'B', resource: 'r', actions: ['read'], includeDescendants: true, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2026-06-01T00:00:00.000Z', state: 'ACTIVE', version: 1 },
  ];
  assert.deepEqual(api.calculateMoveGrantDelta!({ grants, movedTenantIds: ['A1'], oldExternalAncestorIds: [], newExternalAncestorIds: ['B'], now }), {
    added: [{ grantId: 'starts-now', subjectId: 's1', resource: 'r', action: 'read', movedTarget: 'A1' }],
    removed: [],
  });
});

test('T39 stops grant scope expansion at the configured plan limit', () => {
  const api = tenantCore as typeof tenantCore & {
    calculateMoveGrantDelta?: (input: MoveGrantDeltaInput & { readonly maxEntries?: number }) => MoveGrantDelta;
  };
  const grant: MoveGrant = { id: 'bounded', subjectId: 'reader', targetTenantId: 'B', resource: 'r', actions: ['read', 'write'],
    includeDescendants: true, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: 1 };
  assert.throws(() => api.calculateMoveGrantDelta!({ grants: [grant], movedTenantIds: ['A1', 'A2'], oldExternalAncestorIds: [],
    newExternalAncestorIds: ['B'], now: Date.parse('2026-06-01T00:00:00.000Z'), maxEntries: 3 }), /MOVE_LIMIT_EXCEEDED/);
  assert.throws(() => api.calculateMoveGrantDelta!({ grants: [grant], movedTenantIds: ['A1'], oldExternalAncestorIds: [],
    newExternalAncestorIds: ['B'], now: Date.parse('2026-06-01T00:00:00.000Z'), maxEntries: 50_001 }), /INVALID_INPUT/);
});

test('T39 rejects malformed grants with duplicate actions before producing duplicated approvals', () => {
  const api = tenantCore as typeof tenantCore & {
    calculateMoveGrantDelta?: (input: MoveGrantDeltaInput) => MoveGrantDelta;
  };
  const duplicate: MoveGrant = { id: 'duplicate', subjectId: 'reader', targetTenantId: 'B', resource: 'r', actions: ['read', 'read'],
    includeDescendants: true, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: 1 };
  assert.throws(() => api.calculateMoveGrantDelta!({ grants: [duplicate], movedTenantIds: ['A1'], oldExternalAncestorIds: [],
    newExternalAncestorIds: ['B'], now: Date.parse('2026-06-01T00:00:00.000Z') }), /INVALID_INPUT/);
});

test('T39 rejects duplicate grant identities before producing duplicated deltas', () => {
  const api = tenantCore as typeof tenantCore & { calculateMoveGrantDelta?: (input: MoveGrantDeltaInput) => MoveGrantDelta };
  const grant: MoveGrant = { id: 'same-id', subjectId: 'reader', targetTenantId: 'B', resource: 'r', actions: ['read'],
    includeDescendants: true, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: 1 };
  assert.throws(() => api.calculateMoveGrantDelta!({ grants: [grant, { ...grant, resource: 'other' }], movedTenantIds: ['A1'], oldExternalAncestorIds: [],
    newExternalAncestorIds: ['B'], now: Date.parse('2026-06-01T00:00:00.000Z') }), /INVALID_INPUT/);
});

test('T39 malformed runtime IDs and grant fields return domain errors', () => {
  const api = tenantCore as typeof tenantCore & {
    calculateMoveGrantDelta?: (input: MoveGrantDeltaInput) => MoveGrantDelta;
  };
  const base = { grants: [], movedTenantIds: ['A1'], oldExternalAncestorIds: [], newExternalAncestorIds: ['B'], now: 1 };
  assert.throws(() => api.calculateMoveGrantDelta!({ ...base, movedTenantIds: [null] } as unknown as MoveGrantDeltaInput), /INVALID_INPUT/);
  assert.throws(() => api.calculateMoveGrantDelta!({ ...base, grants: [null] } as unknown as MoveGrantDeltaInput), /INVALID_INPUT/);
});

test('T39 accepts only migration-policy canonical IDs and canonical timestamps', () => {
  const api = tenantCore as typeof tenantCore & { calculateMoveGrantDelta?: (input: MoveGrantDeltaInput) => MoveGrantDelta };
  const grant: MoveGrant = { id: 'grant-1', subjectId: 'reader-1', targetTenantId: 'old-parent', resource: 'orders', actions: ['read'],
    includeDescendants: true, validFrom: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: 1 };
  const base = { grants: [grant], movedTenantIds: ['child-1'], oldExternalAncestorIds: ['old-parent'], newExternalAncestorIds: ['new-parent'], now: Date.parse('2026-06-01T00:00:00.000Z') };
  assert.throws(() => api.calculateMoveGrantDelta!({ ...base, movedTenantIds: ['child 1'] }), /INVALID_INPUT/);
  assert.throws(() => api.calculateMoveGrantDelta!({ ...base, grants: [{ ...grant, id: 'grant id' }] }), /INVALID_INPUT/);
  assert.throws(() => api.calculateMoveGrantDelta!({ ...base, grants: [{ ...grant, validFrom: '2026-01-01' }] }), /INVALID_INPUT/);
  assert.throws(() => api.calculateMoveGrantDelta!({ ...base, grants: [{ ...grant, expiresAt: '2027-01-01T00:00:00+00:00' }] }), /INVALID_INPUT/);
});

test('T39 rejects sparse ID arrays instead of silently accepting holes', () => {
  const api = tenantCore as typeof tenantCore & { calculateMoveGrantDelta?: (input: MoveGrantDeltaInput) => MoveGrantDelta };
  const input = { grants: [], movedTenantIds: new Array(1), oldExternalAncestorIds: [], newExternalAncestorIds: [], now: 1 };
  assert.throws(() => api.calculateMoveGrantDelta!(input as unknown as MoveGrantDeltaInput), /INVALID_INPUT/);
});
