import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantLifecycleService } from '../../packages/tenant-core/src/application/tenant-lifecycle.js';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { Tenant } from '../../packages/tenant-core/src/model/tenant.js';
import type { TenantLifecycleRecord, TenantPurgeWorkflow } from '../../packages/tenant-core/src/model/tenant-lifecycle.js';
import type { TenantLifecycleTransactionScope } from '../../packages/tenant-core/src/ports/tenant-lifecycle.js';

const actor: TenantContext = { subjectId: 'operator-a', sessionRef: 'session-a', identityVersion: 1,
  verifiedAt: '2026-11-20T00:00:00.000Z', selectedTenantId: 'tenant-a' };
const initial: Tenant = { id: 'tenant-a', parentId: null, name: 'Tenant A', localState: 'INACTIVE',
  provisioningState: 'READY', isolationMode: 'SHARED', version: 4 };

function setup(options: { children?: number; retentionMs?: number | null; localState?: Tenant['localState']; provisioningState?: Tenant['provisioningState']; replayAtConsume?: boolean } = {}) {
  let tenant: Tenant = { ...initial, localState: options.localState ?? initial.localState, provisioningState: options.provisioningState ?? initial.provisioningState };
  let record: TenantLifecycleRecord | null = null;
  let confirmation: { id: string; tenantId: string; actorSubjectId: string; actorSessionRef: string; expectedTenantVersion: number; expiresAt: string; consumedWorkflowId: string | null } | null = null;
  let workflow: TenantPurgeWorkflow | null = null;
  const events: string[] = [];
  const auditRequestIds: string[] = [];
  let purgeStartCalls = 0;
  let treeVersionIncrements = 0;
  const idempotencyRows = new Map<string, { inputHash: string; ownerToken: string; resultRef: string | null }>();
  let ids = 0;
  const lifecycle = {
    async claimIdempotency(key: { subjectId: string; scope: string; operation: string; key: string }, inputHash: string) {
      const rowKey = `${key.subjectId}:${key.scope}:${key.operation}:${key.key}`;
      const current = idempotencyRows.get(rowKey);
      if (current) {
        if (current.inputHash !== inputHash) throw new TenantError('IDEMPOTENCY_CONFLICT');
        return current.resultRef === null ? { status: 'IN_PROGRESS' as const } : { status: 'COMPLETE' as const, resultRef: current.resultRef };
      }
      const ownerToken = `owner-${idempotencyRows.size + 1}`;
      idempotencyRows.set(rowKey, { inputHash, ownerToken, resultRef: null });
      return { status: 'CLAIMED' as const, ownerToken };
    },
    async completeIdempotency(key: { subjectId: string; scope: string; operation: string; key: string }, inputHash: string, ownerToken: string, resultRef: string) {
      const rowKey = `${key.subjectId}:${key.scope}:${key.operation}:${key.key}`;
      const current = idempotencyRows.get(rowKey);
      if (!current || current.inputHash !== inputHash || current.ownerToken !== ownerToken) throw new TenantError('IDEMPOTENCY_CONFLICT');
      current.resultRef = resultRef;
    },
    async getRecord() { return record; },
    async assertStateChangeAllowed() {},
    async saveArchiveRecord(next: TenantLifecycleRecord) { record = next; },
    async clearArchiveRecord() { record = null; },
    async assertRestoreReady() {},
    async createConfirmation(next: NonNullable<typeof confirmation>) { confirmation = next; },
    async getConfirmation() { return confirmation; },
    async consumeConfirmationAndCreateWorkflow(id: string, input: Omit<TenantPurgeWorkflow, 'state'|'step'|'resumeStep'|'securityIntentId'|'cursor'|'attempt'|'owner'|'leaseUntil'|'version'|'updatedAt'>) {
      if (!confirmation || confirmation.id !== id) throw new TenantError('CONFLICT');
      if (confirmation.consumedWorkflowId) return { status: 'REPLAYED' as const, workflowId: confirmation.consumedWorkflowId,
        tenantId: input.tenantId, expectedTenantVersion: input.expectedTenantVersion };
      if (options.replayAtConsume) {
        const workflowId = `race-winner-${input.id}`;
        confirmation = { ...confirmation, consumedWorkflowId: workflowId };
        workflow = { ...input, id: workflowId, state: 'COMPLETE', step: 'COMPLETE', resumeStep: null, securityIntentId: null,
          cursor: 8, attempt: 2, owner: null, leaseUntil: null, version: 9, updatedAt: input.createdAt };
        return { status: 'REPLAYED' as const, workflowId, tenantId: input.tenantId, expectedTenantVersion: input.expectedTenantVersion };
      }
      confirmation = { ...confirmation, consumedWorkflowId: input.id };
      workflow = { ...input, state: 'PENDING', step: 'CHECK_CHILDREN', resumeStep: null, securityIntentId: null,
        cursor: 0, attempt: 0, owner: null, leaseUntil: null, version: 1, updatedAt: input.createdAt };
      return { status: 'CREATED' as const, workflowId: input.id, tenantId: input.tenantId, expectedTenantVersion: input.expectedTenantVersion };
    },
    async getWorkflow() { return workflow; },
    async bindSecurityIntent(id: string, intentId: string) { void id; if (workflow) workflow = { ...workflow, securityIntentId: intentId }; },
    async startPurge(_id: string) { void _id; if (tenant.localState === 'ARCHIVED') tenant = { ...tenant, localState: 'PURGING', version: tenant.version + 1 }; },
  };
  const tx = {
    tenants: {
      async get() { return tenant; }, async updateVersioned(next: Tenant) { tenant = next; }, async lockTree() {},
      async incrementTreeVersion() { treeVersionIncrements += 1; return treeVersionIncrements; },
      async listTreePage(_id: string, _relation: string, _includeSelf: boolean, _afterId: string | null, limit: number) {
        if (_relation === 'children') assert.equal(limit, 1);
        return Array.from({ length: options.children ?? 0 }, (_, index) => ({ id: `child-${index}` })).slice(0, limit);
      },
    },
    lifecycle,
    management: { async checkManagement(_actor: TenantContext, _tenantId: string, action: string) { events.push(`authorize:${action}`); } },
    async appendAudit(event: { action: string; requestId: string }) { events.push(`audit:${event.action}`); auditRequestIds.push(event.requestId); },
    async appendOutbox(event: { type: string }) { events.push(`outbox:${event.type}`); },
  } as unknown as TenantLifecycleTransactionScope;
  const service = new TenantLifecycleService({
    uow: { async transaction(work) { return work(tx); } },
    retention: { async getRetentionMs() { return options.retentionMs === undefined ? 1000 : options.retentionMs; } },
    purgeStarter: { async start() { purgeStartCalls++; return 'STARTED'; } },
    clock: { now: () => '2026-11-20T00:00:10.000Z' }, nextId: () => `id-${++ids}`,
  });
  return { service, tenant: () => tenant, record: () => record, confirmation: () => confirmation, workflow: () => workflow,
    advanceWorkflow(next: TenantPurgeWorkflow) { workflow = next; }, purgeStartCalls: () => purgeStartCalls,
    events, auditRequestIds, treeVersionIncrements: () => treeVersionIncrements, lifecycle };
}

test('deactivation changes only the target, invalidates the tree version and records the request id', async () => {
  const state = setup({ localState: 'ACTIVE', children: 2 });

  const result = await state.service.deactivate(actor, 'tenant-a', 4, 'http-deactivate-request');

  assert.equal(result.localState, 'INACTIVE');
  assert.equal(result.version, 5);
  assert.equal(state.treeVersionIncrements(), 1);
  assert.deepEqual(state.events, ['authorize:tenant:deactivate', 'audit:tenant.deactivated', 'outbox:tenant.deactivated']);
  assert.deepEqual(state.auditRequestIds, ['http-deactivate-request']);
});

test('lifecycle idempotency replays the committed tenant and rejects a reused key with a different fingerprint', async () => {
  const state = setup({ localState: 'ACTIVE' });
  const idempotency = { key: 'deactivate-once', inputHash: 'a'.repeat(64) };

  const first = await state.service.deactivate(actor, 'tenant-a', 4, 'first-http-request', idempotency);
  const replay = await state.service.deactivate(actor, 'tenant-a', 4, 'retry-http-request', idempotency);

  assert.deepEqual(replay, first);
  assert.equal(state.tenant().version, 5);
  assert.equal(state.treeVersionIncrements(), 1);
  assert.deepEqual(state.auditRequestIds, ['first-http-request']);
  await assert.rejects(state.service.deactivate(actor, 'tenant-a', 4, undefined, { key: idempotency.key, inputHash: 'b'.repeat(64) }),
    error => error instanceof TenantError && error.code === 'IDEMPOTENCY_CONFLICT');
});

test('archive and restore replays are atomic with tree-version invalidation', async () => {
  const state = setup({ localState: 'INACTIVE', retentionMs: 0 });
  const archiveKey = { key: 'archive-once', inputHash: 'c'.repeat(64) };
  const archived = await state.service.archive(actor, 'tenant-a', 4, 'archive-request-1', archiveKey);
  const archiveReplay = await state.service.archive(actor, 'tenant-a', 4, 'archive-request-2', archiveKey);
  assert.deepEqual(archiveReplay, archived);
  assert.equal(archived.localState, 'ARCHIVED');
  assert.equal(state.treeVersionIncrements(), 1);
  assert.deepEqual(state.auditRequestIds, ['archive-request-1']);

  const restoreKey = { key: 'restore-once', inputHash: 'd'.repeat(64) };
  const restored = await state.service.restore(actor, 'tenant-a', 5, 'restore-request-1', restoreKey);
  const restoreReplay = await state.service.restore(actor, 'tenant-a', 5, 'restore-request-2', restoreKey);
  assert.deepEqual(restoreReplay, restored);
  assert.equal(restored.localState, 'INACTIVE');
  assert.equal(restored.version, 6);
  assert.equal(state.treeVersionIncrements(), 2);
  assert.deepEqual(state.auditRequestIds, ['archive-request-1', 'restore-request-1']);
});

test('purge preview idempotency returns the original confirmation without creating another', async () => {
  const state = setup({ localState: 'INACTIVE', retentionMs: 0 });
  const archived = await state.service.archive(actor, 'tenant-a', 4);
  const idempotency = { key: 'preview-once', inputHash: 'e'.repeat(64) };

  const preview = await state.service.preparePurge(actor, 'tenant-a', archived.version, 'preview-request-1', idempotency);
  const replay = await state.service.preparePurge(actor, 'tenant-a', archived.version, 'preview-request-2', idempotency);

  assert.deepEqual(replay, preview);
  assert.equal(state.confirmation()?.id, preview.confirmationId);
  assert.equal(state.confirmation()?.expectedTenantVersion, archived.version);
});

test('purge confirmation consumes once and replays its stable job result for the same idempotency key', async () => {
  const state = setup({ localState: 'INACTIVE', retentionMs: 0 });
  const archived = await state.service.archive(actor, 'tenant-a', 4);
  const preview = await state.service.preparePurge(actor, 'tenant-a', archived.version);
  await assert.rejects(Reflect.apply(state.service.confirmPurge, state.service, [actor, preview.confirmationId]),
    error => error instanceof TenantError && error.code === 'INVALID_INPUT');
  const idempotency = { key: 'purge-confirm-once', inputHash: 'f'.repeat(64) };
  const first = await state.service.confirmPurge(actor, preview.confirmationId, {
    tenantId: 'tenant-a', expectedTenantVersion: archived.version, requestId: 'purge-request-first', idempotency,
  });
  const currentWorkflow = state.workflow()!;
  state.advanceWorkflow({ ...currentWorkflow, state: 'COMPLETE', step: 'COMPLETE', cursor: 8, version: 7,
    updatedAt: '2026-11-20T00:00:09.000Z' });
  const replay = await state.service.confirmPurge(actor, preview.confirmationId, {
    tenantId: 'tenant-a', expectedTenantVersion: archived.version, requestId: 'purge-request-retry', idempotency,
  });

  assert.equal(first.workflowId, replay.workflowId);
  assert.equal(replay.status, 'REPLAYED');
  assert.equal(replay.state, 'COMPLETED');
  assert.equal(replay.version, 7);
  assert.equal(replay.requestId, 'purge-request-first');
  assert.equal(state.purgeStartCalls(), 1, 'a completed replay must not start the worker again');
  await assert.rejects(state.service.confirmPurge(actor, preview.confirmationId, {
    tenantId: 'tenant-a', expectedTenantVersion: archived.version + 1, idempotency: { key: idempotency.key, inputHash: '0'.repeat(64) },
  }), error => error instanceof TenantError && error.code === 'IDEMPOTENCY_CONFLICT');
});

test('a concurrent confirmation replay hydrates the persisted workflow before returning or starting a worker', async () => {
  const state = setup({ localState: 'INACTIVE', retentionMs: 0, replayAtConsume: true });
  const archived = await state.service.archive(actor, 'tenant-a', 4);
  const preview = await state.service.preparePurge(actor, 'tenant-a', archived.version);
  const replay = await state.service.confirmPurge(actor, preview.confirmationId, {
    tenantId: 'tenant-a', expectedTenantVersion: archived.version,
  });

  assert.equal(replay.status, 'REPLAYED');
  assert.equal(replay.workflowId, state.confirmation()?.consumedWorkflowId);
  assert.equal(replay.state, 'COMPLETED');
  assert.equal(replay.version, 9);
  assert.equal(state.purgeStartCalls(), 0, 'a completed workflow won by a concurrent request must not be restarted');
});

test('lifecycle commands accept platform actors with no selected tenant', async () => {
  const state = setup({ localState: 'ACTIVE' });
  const platformActor = { ...actor, selectedTenantId: null };

  const result = await state.service.deactivate(platformActor, 'tenant-a', 4, 'platform-deactivate-request');

  assert.equal(result.localState, 'INACTIVE');
  assert.equal(result.version, 5);
});

test('activation requires a ready inactive target and does not require active ancestors', async () => {
  const state = setup();

  const result = await state.service.activate(actor, 'tenant-a', 4, 'http-activate-request');

  assert.equal(result.localState, 'ACTIVE');
  assert.equal(result.version, 5);
  assert.equal(state.treeVersionIncrements(), 1);
  assert.deepEqual(state.events, ['authorize:tenant:activate', 'audit:tenant.activated', 'outbox:tenant.activated']);
  assert.deepEqual(state.auditRequestIds, ['http-activate-request']);

  const notReady = setup({ provisioningState: 'PENDING' });
  await assert.rejects(notReady.service.activate(actor, 'tenant-a', 4), error => error instanceof TenantError && error.code === 'INVALID_PARENT_STATE');
  assert.equal(notReady.tenant().localState, 'INACTIVE');
  assert.equal(notReady.treeVersionIncrements(), 0);
});

test('archive writes versioned retention metadata and matching audit/outbox events', async () => {
  const state = setup();
  const result = await state.service.archive(actor,'tenant-a',4);
  assert.equal(result.localState,'ARCHIVED');
  assert.equal(result.version,5);
  assert.equal(state.record()?.version,5);
  assert.equal(state.record()?.purgeEligibleAt,'2026-11-20T00:00:11.000Z');
  assert.deepEqual(state.events,['authorize:tenant:archive','audit:tenant.archived','outbox:tenant.archived']);
});

test('archive refuses an unprocessed child without changing tenant state or emitting events', async () => {
  const state = setup({ children: 1 });
  await assert.rejects(state.service.archive(actor,'tenant-a',4), error => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal(state.tenant().localState,'INACTIVE');
  assert.deepEqual(state.events,['authorize:tenant:archive']);
});

test('purge confirmation is refused before the retention deadline', async () => {
  const state = setup();
  const archived = await state.service.archive(actor,'tenant-a',4);
  assert.equal(archived.version,5);
  await assert.rejects(state.service.preparePurge(actor,'tenant-a',5), error => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal(state.confirmation(),null);
});
