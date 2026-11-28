import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { advanceIsolationMigration, createIsolationMigration, isValidIsolationMigrationSnapshot } from '../../packages/tenant-core/src/policies/isolation-migration.js';
import type { IsolationMigration, IsolationMigrationEvent } from '../../packages/tenant-core/src/model/isolation-migration.js';

const input = {
  id: 'migration-1', tenantId: 'tenant-a',
  routeSnapshots: [
    { bindingId: 'binding-a', routeId: 'route-a', tenantId: 'tenant-a', moduleId: 'orders', alias: 'primary', sourceId: 'shared-a', targetSourceId: 'dedicated-a', bindingVersion: 1, version: 2 },
    { bindingId: 'binding-b', routeId: 'route-b', tenantId: 'tenant-a', moduleId: 'billing', alias: 'primary', sourceId: 'shared-a', targetSourceId: 'dedicated-a', bindingVersion: 3, version: 4 },
  ],
  datasetIds: ['orders.data', 'billing.data'],
  createdAt: '2026-11-20T00:00:00.000Z',
} as const;

function apply(migration: IsolationMigration, event: IsolationMigrationEvent): IsolationMigration {
  return advanceIsolationMigration(migration, event, '2026-11-20T00:01:00.000Z');
}

test('migration snapshots every binding and starts with an immutable bounded cursor', () => {
  const migration = createIsolationMigration(input);
  assert.equal(migration.state, 'REQUESTED');
  assert.equal(migration.cursor, 0);
  assert.equal(migration.version, 1);
  assert.equal(migration.routeSnapshots.length, 2);
  assert.ok(Object.isFrozen(migration));
  assert.ok(Object.isFrozen(migration.routeSnapshots));
  assert.ok(Object.isFrozen(migration.datasetIds));
});

test('migration rejects duplicate routes, duplicate datasets and a no-op source mapping', () => {
  assert.throws(() => createIsolationMigration({ ...input, routeSnapshots: [input.routeSnapshots[0], input.routeSnapshots[0]] }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => createIsolationMigration({ ...input, datasetIds: ['orders.data', 'orders.data'] }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => createIsolationMigration({ ...input, routeSnapshots: input.routeSnapshots.map(route => ({ ...route, targetSourceId: route.sourceId })) }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('copy and verification advance exactly one dataset at a time before route publication', () => {
  let migration = createIsolationMigration(input);
  migration = apply(migration, 'WRITE_FROZEN');
  migration = apply(migration, 'COPY_STARTED');
  migration = apply(migration, 'DATASET_COPIED');
  assert.equal(migration.state, 'COPYING');
  assert.equal(migration.cursor, 1);
  migration = apply(migration, 'DATASET_COPIED');
  assert.equal(migration.state, 'VERIFYING');
  assert.equal(migration.cursor, 0);
  migration = apply(migration, 'DATASET_VERIFIED');
  assert.equal(migration.state, 'VERIFYING');
  assert.equal(migration.cursor, 1);
  migration = apply(migration, 'DATASET_VERIFIED');
  assert.equal(migration.state, 'ALL_FROZEN');
  assert.equal(migration.cursor, 0);
});

test('migration refuses skipped phases and cannot publish until all datasets verify', () => {
  const migration = createIsolationMigration(input);
  assert.throws(() => apply(migration, 'ROUTES_SWITCHED'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  let copying = apply(apply(migration, 'WRITE_FROZEN'), 'COPY_STARTED');
  assert.throws(() => apply(copying, 'DATASET_VERIFIED'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  copying = apply(copying, 'DATASET_COPIED');
  assert.throws(() => apply(copying, 'ROUTES_SWITCHED'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
});

test('authorization loss blocks and resumes the exact durable phase', () => {
  let migration = createIsolationMigration(input);
  migration = apply(apply(migration, 'WRITE_FROZEN'), 'COPY_STARTED');
  const blocked = apply(migration, 'AUTHORIZATION_LOST');
  assert.equal(blocked.state, 'BLOCKED_AUTH');
  assert.equal(blocked.resumeState, 'COPYING');
  const resumed = apply(blocked, 'AUTHORIZATION_RESTORED');
  assert.equal(resumed.state, 'COPYING');
  assert.equal(resumed.resumeState, null);
  assert.equal(resumed.cursor, 0);
});

test('rollback checkpoints reverse-copy and verify every dataset before restoring routes', () => {
  let migration = createIsolationMigration(input);
  migration = apply(apply(migration,'WRITE_FROZEN'),'COPY_STARTED');
  migration = apply(migration,'DATASET_COPIED');
  migration = apply(migration,'DATASET_COPIED');
  migration = apply(migration,'DATASET_VERIFIED');
  migration = apply(migration,'DATASET_VERIFIED');
  migration = apply(migration,'ROUTES_SWITCHED');
  migration = apply(migration,'TARGET_VERIFY_STARTED');
  migration = apply(migration,'TARGET_VERIFIED');
  migration = apply(migration,'UNFROZEN');
  assert.equal(migration.state,'COMPLETE');
  migration = apply(migration,'ROLLBACK_REQUESTED');
  assert.equal(migration.state,'ROLLBACK_COPYING');
  migration = apply(migration,'ROLLBACK_DATASET_COPIED');
  assert.deepEqual([migration.state,migration.cursor],['ROLLBACK_VERIFYING',0]);
  migration = apply(migration,'ROLLBACK_DATASET_VERIFIED');
  assert.deepEqual([migration.state,migration.cursor],['ROLLBACK_COPYING',1]);
  migration = apply(migration,'ROLLBACK_DATASET_COPIED');
  migration = apply(migration,'ROLLBACK_DATASET_VERIFIED');
  assert.deepEqual([migration.state,migration.cursor],['ROLLBACK_RESTORING',0]);
  migration = apply(migration,'ROLLBACK_ROUTES_RESTORED');
  assert.equal(migration.state,'ROLLED_BACK');
  assert.throws(() => apply(migration,'ROLLBACK_REQUESTED'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
});

test('authorization loss during UNKNOWN preserves the exact pending operation', () => {
  let migration = createIsolationMigration(input);
  migration = apply(apply(migration,'WRITE_FROZEN'),'COPY_STARTED');
  migration = apply(migration,'OUTCOME_UNKNOWN');
  migration = apply(migration,'AUTHORIZATION_LOST');
  assert.deepEqual([migration.state,migration.resumeState],['BLOCKED_AUTH','COPYING']);
});

test('unknown provider outcome is stable and cannot advance or replay a phase', () => {
  let migration = createIsolationMigration(input);
  migration = apply(apply(migration, 'WRITE_FROZEN'), 'COPY_STARTED');
  const unknown = apply(migration, 'OUTCOME_UNKNOWN');
  assert.equal(unknown.state, 'UNKNOWN');
  assert.equal(unknown.resumeState, 'COPYING');
  assert.throws(() => apply(unknown, 'DATASET_COPIED'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.throws(() => apply(unknown, 'OUTCOME_UNKNOWN'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
});

test('snapshot validation rejects malformed versions, timestamps and cross-tenant bindings', () => {
  assert.throws(() => createIsolationMigration({ ...input, routeSnapshots: input.routeSnapshots.map(route => ({ ...route, version: 0 })) }), /INVALID_INPUT/);
  assert.throws(() => createIsolationMigration({ ...input, createdAt: 'yesterday' }), /INVALID_INPUT/);
  assert.throws(() => createIsolationMigration({ ...input, routeSnapshots: input.routeSnapshots.map((route, i) => ({ ...route, tenantId: i ? 'tenant-b' : 'tenant-a' })) }), /INVALID_INPUT/);
  const oversizedVersion = { ...createIsolationMigration(input), state: 'WRITE_FROZEN' as const, cursor: 0 as const, resumeState: null,
    version: 2_147_483_648, updatedAt: '2026-11-20T00:01:00.000Z' };
  assert.equal(isValidIsolationMigrationSnapshot(oversizedVersion), false, 'the snapshot bound must match the transition version domain');
  assert.throws(() => advanceIsolationMigration(oversizedVersion, 'COPY_STARTED', '2026-11-20T00:02:00.000Z'), /INVALID_INPUT/);
});

test('snapshot validation binds cursors to the active or saved phase and rejects phantom rollback state', () => {
  const migration = createIsolationMigration(input);
  for (const invalid of [
    { ...migration, state: 'ALL_FROZEN' as const, cursor: 1, version: 2, updatedAt: '2026-11-20T00:01:00.000Z' },
    { ...migration, state: 'UNKNOWN' as const, resumeState: 'ALL_FROZEN' as const, cursor: 1, version: 2, updatedAt: '2026-11-20T00:01:00.000Z' },
    { ...migration, state: 'BLOCKED_AUTH' as const, resumeState: 'ROLLBACK_RESTORING' as const, cursor: 1, version: 2, updatedAt: '2026-11-20T00:01:00.000Z' },
    { ...migration, state: 'ROLLING_BACK' as IsolationMigration['state'], version: 2, updatedAt: '2026-11-20T00:01:00.000Z' },
  ]) {
    assert.throws(() => advanceIsolationMigration(invalid as unknown as IsolationMigration, 'AUTHORIZATION_LOST', '2026-11-20T00:02:00.000Z'),
      (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  }
});

test('failed operations retain the exact resumable phase and require explicit retry', () => {
  let migration = createIsolationMigration(input);
  migration = apply(apply(migration, 'WRITE_FROZEN'), 'COPY_STARTED');
  migration = apply(migration, 'OPERATION_FAILED');
  assert.deepEqual([migration.state, migration.resumeState, migration.cursor], ['FAILED', 'COPYING', 0]);
  migration = apply(migration, 'FAILURE_RETRY_REQUESTED');
  assert.deepEqual([migration.state, migration.resumeState, migration.cursor], ['COPYING', null, 0]);
});

test('runtime state/event values cannot bypass transition guards through object prototype keys', () => {
  const migration = createIsolationMigration(input);
  assert.throws(() => advanceIsolationMigration(migration, 'toString' as IsolationMigrationEvent, '2026-11-20T00:01:00.000Z'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.throws(() => advanceIsolationMigration({ ...migration, state: 'ALIEN' } as unknown as IsolationMigration, 'WRITE_FROZEN', '2026-11-20T00:01:00.000Z'),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('target isolation mode is frozen with the expected tenant version', () => {
  const migration = createIsolationMigration({ ...input,sourceIsolationMode:'SHARED',targetIsolationMode:'DEDICATED',expectedTenantVersion:7 });
  assert.equal(migration.sourceIsolationMode,'SHARED');
  assert.equal(migration.targetIsolationMode,'DEDICATED');
  assert.equal(migration.expectedTenantVersion,7);
  assert.throws(() => createIsolationMigration({ ...input,targetIsolationMode:'SHARED' }),
    (error:unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => createIsolationMigration({ ...input,targetIsolationMode:'DEDICATED',expectedTenantVersion:7 }),
    (error:unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => createIsolationMigration({ ...input,sourceIsolationMode:'SHARED' }),
    (error:unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => createIsolationMigration({ ...input,sourceIsolationMode:'SHARED',targetIsolationMode:'DEDICATED' }),
    (error:unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => createIsolationMigration({ ...input,targetIsolationMode:'SHARED',expectedTenantVersion:0 }),
    (error:unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  const unhydrated = createIsolationMigration(input);
  assert.equal(isValidIsolationMigrationSnapshot(unhydrated),true);
});
