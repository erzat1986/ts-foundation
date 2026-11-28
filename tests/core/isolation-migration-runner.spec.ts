import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { IsolationMigrationRunner } from '../../packages/tenant-core/src/application/isolation-migration.js';
import { advanceIsolationMigration, createIsolationMigration } from '../../packages/tenant-core/src/policies/isolation-migration.js';
import type { IsolationMigration } from '../../packages/tenant-core/src/model/isolation-migration.js';
import type { IsolationMigrationLease } from '../../packages/tenant-core/src/ports/isolation-migration.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';

const actor: TenantContext = {
  subjectId: 'operator-a', sessionRef: 'session-a', identityVersion: 2,
  verifiedAt: '2026-11-20T00:00:00.000Z', selectedTenantId: 'tenant-a',
};
const lease: IsolationMigrationLease = { id: 'migration-a', owner: 'worker-a', attempt: 3 };
const initial = createIsolationMigration({
  id: 'migration-a', tenantId: 'tenant-a',
  routeSnapshots: [{ bindingId: 'binding-a', routeId: 'route-a', tenantId: 'tenant-a', moduleId: 'orders', alias: 'primary', sourceId: 'shared', targetSourceId: 'dedicated', bindingVersion: 1, version: 4 }],
  datasetIds: ['orders.data'], createdAt: '2026-11-20T00:00:00.000Z',
});

function setup(snapshot: IsolationMigration = initial, outcomes: { copy?: 'CONFIRMED' | 'UNKNOWN' | 'FAILED_NO_EFFECT'; verify?: 'VERIFIED' | 'UNKNOWN' | 'MISMATCH'; verifySequence?: readonly ('VERIFIED' | 'UNKNOWN' | 'MISMATCH')[]; proofMismatch?: 'count' | 'checksum' } = {}) {
  let current = snapshot;
  let verifyIndex = 0;
  const calls: string[] = [];
  const assertCredentials = (gotActor: TenantContext, gotLease: IsolationMigrationLease) => {
    assert.equal(gotActor.subjectId, actor.subjectId);
    assert.ok(Object.isFrozen(gotActor), 'runner passes an immutable actor snapshot across async boundaries');
    assert.deepEqual(gotLease, lease);
  };
  const repository = {
    async loadForExecution(gotActor: TenantContext, migrationId: string, gotLease: IsolationMigrationLease) {
      assertCredentials(gotActor, gotLease);
      assert.equal(migrationId, current.id);
      calls.push('load');
      return current;
    },
    async recordAuthorizationLoss(gotActor: TenantContext, migrationId: string, gotLease: IsolationMigrationLease) {
      assertCredentials(gotActor,gotLease);
      assert.equal(migrationId,current.id);
      calls.push('recordAuthorizationLoss');
      return false;
    },
    async checkpoint(gotActor: TenantContext, gotLease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration) {
      assertCredentials(gotActor, gotLease);
      assert.equal(expectedVersion, current.version);
      calls.push(`checkpoint:${next.state}:${next.cursor}`);
      current = next;
    },
    async checkpointCopy(gotActor: TenantContext, gotLease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration) {
      assertCredentials(gotActor, gotLease);
      assert.equal(expectedVersion, current.version);
      calls.push(`checkpointCopy:${next.state}:${next.cursor}`);
      current = next;
    },
    async getCopyReceipt(gotActor: TenantContext, _migrationId: string, _datasetId: string, gotLease: IsolationMigrationLease) {
      assertCredentials(gotActor, gotLease);
      calls.push('getCopyReceipt');
      return null;
    },
    async switchRoutes(gotActor: TenantContext, gotLease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration) {
      assertCredentials(gotActor, gotLease);
      assert.equal(expectedVersion, current.version);
      calls.push('switchRoutes');
      current = next;
    },
    async unfreeze(gotActor: TenantContext, gotLease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration) {
      assertCredentials(gotActor, gotLease);
      assert.equal(expectedVersion, current.version);
      calls.push('unfreeze');
      current = next;
    },
    async beginRollback(gotActor: TenantContext, gotLease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration) {
      assertCredentials(gotActor, gotLease); assert.equal(expectedVersion,current.version); calls.push('beginRollback'); current = next;
    },
    async checkpointRollbackCopy(gotActor: TenantContext, gotLease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration) {
      assertCredentials(gotActor, gotLease); assert.equal(expectedVersion,current.version); calls.push(`checkpointRollbackCopy:${next.state}:${next.cursor}`); current = next;
    },
    async getRollbackCopyReceipt(gotActor: TenantContext, _migrationId: string, _datasetId: string, gotLease: IsolationMigrationLease) {
      assertCredentials(gotActor,gotLease); calls.push('getRollbackCopyReceipt'); return null;
    },
    async restoreRoutes(gotActor: TenantContext, gotLease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration) {
      assertCredentials(gotActor,gotLease); assert.equal(expectedVersion,current.version); calls.push('restoreRoutes'); current = next;
    },
    async restoreAuthorization(gotActor: TenantContext, gotLease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration) {
      assertCredentials(gotActor,gotLease); assert.equal(expectedVersion,current.version); calls.push('restoreAuthorization'); current = next;
    },
  };
  const provider = {
    async lookupCopy(gotActor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string, gotLease: IsolationMigrationLease) {
      assertCredentials(gotActor, gotLease);
      assert.equal(migration.id, 'migration-a');
      assert.equal(datasetId, 'orders.data');
      assert.equal(operationKey, 'isolation-migration:migration-a:copy:orders.data');
      calls.push('lookupCopy');
      return { status: 'NOT_FOUND' as const };
    },
    async copyDataset(gotActor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string, gotLease: IsolationMigrationLease) {
      assertCredentials(gotActor, gotLease);
      assert.equal(migration.id, 'migration-a');
      assert.equal(datasetId, 'orders.data');
      assert.equal(operationKey, 'isolation-migration:migration-a:copy:orders.data');
      calls.push('copyDataset');
      return outcomes.copy === 'CONFIRMED' || outcomes.copy === undefined
        ? { status: 'CONFIRMED' as const, receiptReference: 'copy-receipt-a' }
        : { status: outcomes.copy } as const;
    },
    async verifyDataset(gotActor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string, gotLease: IsolationMigrationLease) {
      assertCredentials(gotActor, gotLease);
      assert.equal(datasetId, 'orders.data');
      assert.equal(operationKey, 'isolation-migration:migration-a:verify:orders.data');
      calls.push('verifyDataset');
      const verifyStatus = outcomes.verifySequence?.[verifyIndex++] ?? outcomes.verify ?? 'VERIFIED';
      return verifyStatus === 'UNKNOWN' || verifyStatus === 'MISMATCH'
        ? { status: verifyStatus } as const
        : { status: 'VERIFIED' as const, sourceCount: 4, targetCount: outcomes.proofMismatch === 'count' ? 3 : 4,
          sourceChecksum: 'a'.repeat(64), targetChecksum: outcomes.proofMismatch === 'checksum' ? 'b'.repeat(64) : 'a'.repeat(64) };
    },
    async verifyTarget(gotActor: TenantContext, migration: IsolationMigration, gotLease: IsolationMigrationLease) {
      assertCredentials(gotActor, gotLease);
      calls.push('verifyTarget');
      return { status: 'VERIFIED' as const, sourceCount: 1, targetCount: 1,
        sourceChecksum: 'd'.repeat(64), targetChecksum: 'd'.repeat(64) };
    },
    async lookupRollbackCopy() { calls.push('lookupRollbackCopy'); return { status: 'NOT_FOUND' as const }; },
    async copyDatasetBack() { calls.push('copyDatasetBack'); return { status: 'CONFIRMED' as const, receiptReference: 'rollback-copy-receipt' }; },
    async verifyDatasetBack() { calls.push('verifyDatasetBack'); return { status: 'VERIFIED' as const,
      sourceCount: 1, targetCount: 1, sourceChecksum: 'a'.repeat(64), targetChecksum: 'a'.repeat(64) }; },
  };
  const runner = new IsolationMigrationRunner({ repository, provider, now: () => '2026-11-20T00:02:00.000Z' });
  return { runner, calls, current: () => current };
}

test('runner advances only one fixed migration step per call using the required lease', async () => {
  const s = setup();
  const result = await s.runner.runNext(actor, 'migration-a', lease);
  assert.deepEqual(result, { status: 'STEP_COMPLETED', step: 'FREEZE_WRITES' });
  assert.deepEqual(s.calls, ['load', 'checkpoint:WRITE_FROZEN:0']);
  assert.equal(s.current().state, 'WRITE_FROZEN');
});

test('runner keeps the entry actor snapshot when the caller mutates its context during repository loading', async () => {
  const s = setup();
  const mutableActor = { ...actor };
  const pending = s.runner.runNext(mutableActor, 'migration-a', lease);
  mutableActor.subjectId = 'operator-b';
  await pending;
  assert.equal(mutableActor.subjectId, 'operator-b', 'the caller-owned context remains independent');
});

test('runner copies one dataset per call and uses a stable idempotency key', async () => {
  let migration = advanceIsolationMigration(initial, 'WRITE_FROZEN', '2026-11-20T00:01:00.000Z');
  migration = advanceIsolationMigration(migration, 'COPY_STARTED', '2026-11-20T00:01:30.000Z');
  const s = setup(migration);
  const result = await s.runner.runNext(actor, 'migration-a', lease);
  assert.deepEqual(result, { status: 'STEP_COMPLETED', step: 'COPY_DATASET' });
  assert.deepEqual(s.calls, ['load', 'getCopyReceipt', 'lookupCopy', 'copyDataset', 'checkpointCopy:VERIFYING:0']);
});

test('runner refuses to advance a dataset when counts or independent checksums differ', async () => {
  let migration = advanceIsolationMigration(initial, 'WRITE_FROZEN', '2026-11-20T00:01:00.000Z');
  migration = advanceIsolationMigration(migration, 'COPY_STARTED', '2026-11-20T00:01:30.000Z');
  migration = advanceIsolationMigration(migration, 'DATASET_COPIED', '2026-11-20T00:01:45.000Z');
  for (const proofMismatch of ['count','checksum'] as const) {
    const s = setup(migration, { proofMismatch });
    assert.deepEqual(await s.runner.runNext(actor, 'migration-a', lease), { status: 'FAILED', step: 'VERIFY_DATASET' });
    assert.equal(s.current().state, 'FAILED');
  }
});

test('runner retries a read-only dataset proof after an UNKNOWN result on the next authorized step', async () => {
  let migration = advanceIsolationMigration(initial, 'WRITE_FROZEN', '2026-11-20T00:01:00.000Z');
  migration = advanceIsolationMigration(migration, 'COPY_STARTED', '2026-11-20T00:01:30.000Z');
  migration = advanceIsolationMigration(migration, 'DATASET_COPIED', '2026-11-20T00:01:45.000Z');
  const s = setup(migration, { verifySequence: ['UNKNOWN','VERIFIED'] });
  assert.deepEqual(await s.runner.runNext(actor, 'migration-a', lease), { status: 'UNKNOWN', step: 'VERIFY_DATASET' });
  assert.deepEqual(await s.runner.runNext(actor, 'migration-a', lease), { status: 'STEP_COMPLETED', step: 'VERIFY_DATASET' });
  assert.equal(s.current().state, 'ALL_FROZEN');
  assert.equal(s.calls.filter(call => call === 'verifyDataset').length, 2);
});

test('runner persists UNKNOWN and never repeats a copy provider call', async () => {
  let migration = advanceIsolationMigration(initial, 'WRITE_FROZEN', '2026-11-20T00:01:00.000Z');
  migration = advanceIsolationMigration(migration, 'COPY_STARTED', '2026-11-20T00:01:30.000Z');
  const s = setup(migration, { copy: 'UNKNOWN' });
  assert.deepEqual(await s.runner.runNext(actor, 'migration-a', lease), { status: 'UNKNOWN', step: 'COPY_DATASET' });
  assert.deepEqual(await s.runner.runNext(actor, 'migration-a', lease), { status: 'UNKNOWN', step: 'COPY_DATASET' });
  assert.equal(s.calls.filter(call => call === 'copyDataset').length, 1);
  assert.equal(s.current().state, 'UNKNOWN');
});

test('runner reconciles a confirmed provider copy after the checkpoint commit is lost', async () => {
  let migration = advanceIsolationMigration(initial, 'WRITE_FROZEN', '2026-11-20T00:01:00.000Z');
  migration = advanceIsolationMigration(migration, 'COPY_STARTED', '2026-11-20T00:01:30.000Z');
  let current = migration;
  let checkpointAttempts = 0;
  let copyCalls = 0;
  let lookups = 0;
  const repository = {
    async loadForExecution() { return current; },
    async recordAuthorizationLoss() { return false; },
    async checkpoint(_actor: TenantContext, _lease: IsolationMigrationLease, _version: number, next: IsolationMigration) {
      checkpointAttempts++;
      if (checkpointAttempts === 1) throw new Error('simulated process loss before checkpoint commit');
      current = next;
    },
    async checkpointCopy(_actor: TenantContext, _lease: IsolationMigrationLease, _version: number, next: IsolationMigration) {
      checkpointAttempts++;
      if (checkpointAttempts === 1) throw new Error('simulated process loss before checkpoint commit');
      current = next;
    },
    async getCopyReceipt() { return null; },
    async switchRoutes() { throw new Error('unexpected route switch'); },
    async unfreeze() { throw new Error('unexpected unfreeze'); },
    async beginRollback() { throw new Error('unexpected rollback start'); },
    async checkpointRollbackCopy() { throw new Error('unexpected rollback copy'); },
    async getRollbackCopyReceipt() { return null; },
    async restoreRoutes() { throw new Error('unexpected rollback restore'); },
    async restoreAuthorization() { throw new Error('unexpected authorization resume'); },
  };
  const provider = {
    async copyDataset() { copyCalls++; return { status: 'CONFIRMED' as const, receiptReference: 'receipt-a' }; },
    async lookupCopy() { lookups++; return copyCalls ? { status: 'CONFIRMED' as const, receiptReference: 'receipt-a' } : { status: 'NOT_FOUND' as const }; },
    async verifyDataset() { return { status: 'VERIFIED' as const, sourceCount: 1, targetCount: 1,
      sourceChecksum: 'b'.repeat(64), targetChecksum: 'b'.repeat(64) }; },
    async verifyTarget() { return { status: 'VERIFIED' as const, sourceCount: 1, targetCount: 1,
      sourceChecksum: 'e'.repeat(64), targetChecksum: 'e'.repeat(64) }; },
    async lookupRollbackCopy() { return { status: 'NOT_FOUND' as const }; },
    async copyDatasetBack() { return { status: 'CONFIRMED' as const, receiptReference: 'rollback-receipt' }; },
    async verifyDatasetBack() { return { status: 'VERIFIED' as const, sourceCount: 1, targetCount: 1,
      sourceChecksum: 'a'.repeat(64), targetChecksum: 'a'.repeat(64) }; },
  };
  const runner = new IsolationMigrationRunner({ repository, provider, now: () => '2026-11-20T00:02:00.000Z' });
  await assert.rejects(runner.runNext(actor, 'migration-a', lease), /simulated process loss/);
  assert.deepEqual(await runner.runNext(actor, 'migration-a', lease), { status: 'STEP_COMPLETED', step: 'COPY_DATASET' });
  assert.equal(copyCalls, 1, 'recovery must not execute the confirmed copy twice');
  assert.equal(lookups, 2, 'recovery must resolve the stable provider operation key before and after the lost checkpoint');
  assert.equal(current.state, 'VERIFYING');
});

test('runner rejects a mismatched lease before reading or dispatching work', async () => {
  const s = setup();
  await assert.rejects(s.runner.runNext(actor, 'migration-a', { ...lease, id: 'other-migration' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_LEASE');
  assert.deepEqual(s.calls, []);
});

test('runner blocks terminal state and returns COMPLETE without provider dispatch', async () => {
  let complete = initial;
  for (const [event, time] of [
    ['WRITE_FROZEN','00:01:00'], ['COPY_STARTED','00:01:10'], ['DATASET_COPIED','00:01:20'],
    ['DATASET_VERIFIED','00:01:30'], ['ROUTES_SWITCHED','00:01:40'], ['TARGET_VERIFY_STARTED','00:01:50'],
    ['TARGET_VERIFIED','00:02:00'], ['UNFROZEN','00:02:10'],
  ] as const) complete = advanceIsolationMigration(complete, event, `2026-11-20T${time}.000Z`);
  const s = setup(complete);
  assert.deepEqual(await s.runner.runNext(actor, 'migration-a', lease), { status: 'COMPLETE' });
  assert.deepEqual(s.calls, ['load']);
});

test('runner requires an explicit authorized action to retry the exact failed phase', async () => {
  let failed = advanceIsolationMigration(initial,'WRITE_FROZEN','2026-11-20T00:01:00.000Z');
  failed = advanceIsolationMigration(failed,'COPY_STARTED','2026-11-20T00:01:30.000Z');
  failed = advanceIsolationMigration(failed,'OPERATION_FAILED','2026-11-20T00:01:45.000Z');
  const s = setup(failed);
  await s.runner.retryFailed(actor,'migration-a',lease);
  assert.equal(s.current().state,'COPYING');
  assert.equal(s.current().cursor,0);
  assert.deepEqual(s.calls,['load','checkpoint:COPYING:0']);
});
