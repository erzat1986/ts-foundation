import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AdministratorService } from '../../packages/tenant-core/src/application/administrator.js';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { GrantAdministratorCommand } from '../../packages/tenant-core/src/application/administrator.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { UnitOfWork } from '../../packages/tenant-core/src/ports/index.js';

const actor: TenantContext = {
  subjectId: 'platform-admin', sessionRef: 'session-a', identityVersion: 1,
  verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'tenant-a',
};

test('administrator grant rejects malformed command and nested fields before UOW entry', async () => {
  let opened = 0;
  const uow = { async transaction() { opened++; throw new Error('transaction must not start'); } } as unknown as UnitOfWork;
  const service = new AdministratorService(uow, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' });
  const malformed: unknown[] = [
    undefined,
    null,
    {},
    { subjectId: 'subject-a', scope: null, actions: ['tenant:read'], isOwner: false },
    { subjectId: 'subject-a', scope: { type: 'PLATFORM' }, actions: null, isOwner: false },
    { subjectId: 'subject-a', scope: { type: 'SUBTREE' }, actions: ['tenant:read'], isOwner: false },
    { subjectId: 'subject-a', scope: { type: 'PLATFORM' }, actions: ['tenant:read', 7], isOwner: false },
    { subjectId: 'subject-a', scope: { type: 'PLATFORM' }, actions: ['tenant:read'], isOwner: 'false' },
  ];

  for (const command of malformed) {
    await assert.rejects(service.grantAdministrator(actor, command as GrantAdministratorCommand),
      error => error instanceof TenantError && error.code === 'INVALID_INPUT');
  }
  assert.equal(opened, 0);
});

test('administrator grant keeps the entry actor across asynchronous identity verification', async () => {
  const mutableActor = { ...actor };
  const stop = new Error('stop after authorization');
  let observedSubjectId: string | undefined;
  const service = new AdministratorService({
    async transaction(work: Parameters<UnitOfWork['transaction']>[0]) {
      return work({
        tenants: { async lockTree() {} },
        identities: { async verifyIdentity() { mutableActor.subjectId = 'changed-subject'; } },
        management: { async checkPlatform(value: TenantContext) {
          observedSubjectId = value.subjectId;
          throw stop;
        } },
      } as never);
    },
  } as unknown as UnitOfWork, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' });

  await assert.rejects(service.grantAdministrator(mutableActor, {
    subjectId: 'target-subject', scope: { type: 'PLATFORM' }, actions: ['tenant:read'], isOwner: false,
  }), error => error === stop);
  assert.equal(observedSubjectId, actor.subjectId);
});

test('administrator update writes the same actions that passed asynchronous authorization', async () => {
  const actions = ['tenant:read'];
  const current = {
    id: 'administrator-a', subjectId: 'target-subject', scope: { type: 'SUBTREE' as const, tenantId: 'tenant-a' },
    actions: ['tenant:read'], isOwner: false, state: 'ACTIVE' as const, version: 1,
  };
  let beginCheck!: () => void;
  let releaseCheck!: () => void;
  const checkStarted = new Promise<void>(resolve => { beginCheck = resolve; });
  const checkBarrier = new Promise<void>(resolve => { releaseCheck = resolve; });
  let writtenActions: readonly string[] | undefined;
  const service = new AdministratorService({
    async transaction(work: Parameters<UnitOfWork['transaction']>[0]) {
      return work({
        tenants: { async lockTree() {} },
        identities: {
          async verifyIdentity() {},
          async getAdministrator() { return current; },
          async updateAdministrator(_id: string, _tenantId: string, _version: number, change: { readonly actions?: readonly string[] }) {
            writtenActions = change.actions;
            return { ...current, actions: change.actions ?? current.actions, version: 2 };
          },
        },
        management: { async checkManagement(_actor: TenantContext, _tenantId: string, action: string) {
          if (action === 'tenant:read') { beginCheck(); await checkBarrier; }
        } },
        async appendAudit() {}, async appendOutbox() {},
      } as never);
    },
  } as unknown as UnitOfWork, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' });

  const pending = service.updateAdministrator(actor, 'administrator-a', {
    tenantId: 'tenant-a', expectedVersion: 1, actions,
  });
  await checkStarted;
  actions[0] = '*';
  releaseCheck();
  await pending;

  assert.deepEqual(writtenActions, ['tenant:read']);
});

test('administrator grant keeps request and idempotency options from method entry', async () => {
  let begin!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let claimedKey = '';
  let auditRequestId = '';
  const options = { requestId: 'request-a', idempotency: { key: 'key-a', inputHash: 'a'.repeat(64) } };
  const service = new AdministratorService({
    async transaction(work: Parameters<UnitOfWork['transaction']>[0]) {
      return work({
        tenants: { async lockTree() {} },
        identities: { async verifyIdentity() { begin(); await barrier; }, async grantAdministrator() {} },
        management: { async checkPlatform() {} },
        idempotency: { async claimIdempotency(key: { readonly key: string }) { claimedKey = key.key; return { status: 'CLAIMED', ownerToken: 'owner' }; },
          async completeIdempotency() {} },
        async appendAudit(entry: { readonly requestId?: string }) { auditRequestId = entry.requestId ?? ''; }, async appendOutbox() {},
      } as never);
    },
  } as unknown as UnitOfWork, () => 'administrator-a', { now: () => '2026-01-01T00:00:00.000Z' });
  const pending = service.grantAdministrator(actor, {
    subjectId: 'target-subject', scope: { type: 'PLATFORM' }, actions: ['tenant:read'], isOwner: false,
  }, options);
  await started;
  options.requestId = 'request-b';
  options.idempotency.key = 'key-b';
  release();
  await pending;
  assert.equal(claimedKey, 'key-a');
  assert.equal(auditRequestId, 'request-a');
});

test('administrator revoke keeps the expected version captured at method entry', async () => {
  let begin!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const grant = { id: 'administrator-a', subjectId: 'target-subject', scope: { type: 'SUBTREE' as const, tenantId: 'tenant-a' },
    actions: ['tenant:read'], isOwner: false, state: 'ACTIVE' as const, version: 2 };
  let revoked = false;
  const options = { tenantId: 'tenant-a', expectedVersion: 1 };
  const service = new AdministratorService({
    async transaction(work: Parameters<UnitOfWork['transaction']>[0]) {
      return work({
        tenants: { async lockTree() {} },
        identities: { async verifyIdentity() { begin(); await barrier; }, async getAdministrator() { return grant; },
          async revokeAdministrator() { revoked = true; return { ...grant, state: 'REVOKED', version: 3 }; } },
        management: { async checkManagement() {} }, async appendAudit() {}, async appendOutbox() {},
      } as never);
    },
  } as unknown as UnitOfWork, () => 'event-id', { now: () => '2026-01-01T00:00:00.000Z' });
  const pending = service.revokeAdministrator(actor, 'administrator-a', options);
  await started;
  options.expectedVersion = 2;
  release();
  await assert.rejects(pending, error => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal(revoked, false);
});
