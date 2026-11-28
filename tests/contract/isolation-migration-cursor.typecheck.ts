import type { IsolationMigration } from '@ts-foundation/tenant-core';

const base = {
  id: 'migration-1', tenantId: 'tenant-1', routeSnapshots: [], datasetIds: ['dataset-1'],
  createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z', version: 2,
} satisfies Omit<IsolationMigration, 'state' | 'cursor' | 'resumeState'>;

const copying: IsolationMigration = { ...base, state: 'COPYING', cursor: 0, resumeState: null };
const frozen: IsolationMigration = { ...base, state: 'ALL_FROZEN', cursor: 0, resumeState: null };
const recoveringCopy: IsolationMigration = { ...base, state: 'UNKNOWN', cursor: 0, resumeState: 'COPYING' };
const recoveringFrozen: IsolationMigration = { ...base, state: 'FAILED', cursor: 0, resumeState: 'ALL_FROZEN' };

// @ts-expect-error Non-copy/verify phases carry only cursor zero.
const invalidFrozenCursor: IsolationMigration = { ...base, state: 'ALL_FROZEN', cursor: 1, resumeState: null };
// @ts-expect-error Recovery cursor semantics come from resumeState, not UNKNOWN itself.
const invalidRecoveryCursor: IsolationMigration = { ...base, state: 'UNKNOWN', cursor: 1, resumeState: 'ALL_FROZEN' };

void [copying, frozen, recoveringCopy, recoveringFrozen, invalidFrozenCursor, invalidRecoveryCursor];
