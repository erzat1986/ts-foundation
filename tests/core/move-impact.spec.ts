import assert from 'node:assert/strict';
import test from 'node:test';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { calculateTenantMoveImpact } from '../../packages/tenant-core/src/policies/move-impact.js';
import type { TenantMoveImpactData } from '../../packages/tenant-core/src/model/tenant-move-impact.js';

const data: TenantMoveImpactData = {
  internalAncestors: [
    { tenantId: 'source', ancestorTenantId: 'source', depth: 0 },
    { tenantId: 'child', ancestorTenantId: 'child', depth: 0 },
    { tenantId: 'child', ancestorTenantId: 'source', depth: 1 },
  ],
  oldExternalAncestors: ['old-parent', 'old-root'],
  newExternalAncestors: ['new-parent', 'new-root'],
  configCandidates: [
    { tenantId: null, nodeId: 'platform-node', namespace: 'app', key: 'region', version: 1, secretConfigured: false },
    { tenantId: 'old-parent', nodeId: 'old-node', namespace: 'app', key: 'region', version: 2, secretConfigured: true },
    { tenantId: 'new-parent', nodeId: 'new-node', namespace: 'app', key: 'region', version: 3, secretConfigured: false },
    { tenantId: 'source', nodeId: 'local-node', namespace: 'app', key: 'token', version: 4, secretConfigured: true },
  ],
  administrators: [
    { grantId: 'old-grant', subjectId: 'old-admin', scopeTenantId: 'old-parent', actions: ['tenant:read'], version: 5 },
    { grantId: 'new-grant', subjectId: 'new-admin', scopeTenantId: 'new-parent', actions: ['tenant:manage'], version: 6 },
  ],
};

test('move impact compares effective source metadata per moved tenant without exposing config values or secrets', () => {
  const impact = calculateTenantMoveImpact(['source', 'child'], data);
  assert.deepEqual(calculateTenantMoveImpact(['child', 'source'], data), impact,
    'persisted snapshots sort tenant IDs and must not change which closure node is the moved root');
  assert.deepEqual(impact.configurationChanges.map(change => [change.tenantId, change.key, change.before.scope, change.after.scope]), [
    ['child', 'region', 'TENANT', 'TENANT'], ['source', 'region', 'TENANT', 'TENANT'],
  ]);
  assert.equal(impact.configurationChanges.some(change => change.key === 'token'), false, 'a local value remains effective across the move');
  assert.equal(JSON.stringify(impact).includes('secretRef'), false);
  assert.equal(JSON.stringify(impact).includes('setting'), false);
  assert.deepEqual(impact.administratorChanges.map(change => [change.grantId, change.direction, change.affectedTenantCount]), [
    ['new-grant', 'EXPANDS', 2], ['old-grant', 'CONTRACTS', 2],
  ]);
});

test('malformed move impact data fails closed', () => {
  assert.throws(() => calculateTenantMoveImpact(['source', 'child'], { ...data,
    internalAncestors: data.internalAncestors.filter(row => !(row.tenantId === 'child' && row.depth === 1)) }),
  (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.throws(() => calculateTenantMoveImpact(['source', 'source'], data),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.throws(() => calculateTenantMoveImpact(['source', 'child'], { ...data,
    internalAncestors: data.internalAncestors.map(row => row.tenantId === 'child' && row.ancestorTenantId === 'source' ? { ...row, depth: 0 } : row) }),
  (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.throws(() => calculateTenantMoveImpact(['source', 'child'], { ...data, internalAncestors: [null] } as unknown as TenantMoveImpactData),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.throws(() => calculateTenantMoveImpact(['source', 'child'], { ...data, internalAncestors: [17] } as unknown as TenantMoveImpactData),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.throws(() => calculateTenantMoveImpact(['source', 'child'], { ...data, configCandidates: [null] } as unknown as TenantMoveImpactData),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.throws(() => calculateTenantMoveImpact(['source', 'child'], { ...data, administrators: [null] } as unknown as TenantMoveImpactData),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
});

test('moved tenant IDs must be trimmed non-empty strings before building the impact set', () => {
  for (const ids of [[''], [' source'], [null], [42]]) {
    assert.throws(() => calculateTenantMoveImpact(ids as unknown as readonly string[], data),
      (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  }
  assert.throws(() => calculateTenantMoveImpact(new Array(1) as readonly string[], data),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
});

test('internal ancestor evidence must form linked suffix chains, not just plausible depth rows', () => {
  const fabricated: TenantMoveImpactData = {
    ...data,
    internalAncestors: [
      { tenantId: 'source', ancestorTenantId: 'source', depth: 0 },
      { tenantId: 'child', ancestorTenantId: 'child', depth: 0 },
      { tenantId: 'child', ancestorTenantId: 'source', depth: 1 },
      { tenantId: 'unrelated', ancestorTenantId: 'unrelated', depth: 0 },
      { tenantId: 'unrelated', ancestorTenantId: 'source', depth: 1 },
      { tenantId: 'unrelated', ancestorTenantId: 'child', depth: 2 },
    ],
  };
  assert.throws(() => calculateTenantMoveImpact(['source', 'child', 'unrelated'], fabricated),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
});

test('tenant identifiers cannot collide with the platform configuration scope key', () => {
  const impact = calculateTenantMoveImpact(['source'], {
    internalAncestors: [{ tenantId: 'source', ancestorTenantId: 'source', depth: 0 }],
    oldExternalAncestors: ['PLATFORM'], newExternalAncestors: ['new-parent'],
    configCandidates: [
      { tenantId: null, nodeId: 'platform-default', namespace: 'app', key: 'region', version: 1, secretConfigured: false },
      { tenantId: 'PLATFORM', nodeId: 'tenant-platform-id', namespace: 'app', key: 'region', version: 2, secretConfigured: false },
      { tenantId: 'new-parent', nodeId: 'new-parent-config', namespace: 'app', key: 'region', version: 3, secretConfigured: false },
    ], administrators: [],
  });

  assert.equal(impact.configurationChanges.length, 1);
  assert.equal(impact.configurationChanges[0]?.before.tenantId, 'PLATFORM');
  assert.equal(impact.configurationChanges[0]?.after.tenantId, 'new-parent');
});
