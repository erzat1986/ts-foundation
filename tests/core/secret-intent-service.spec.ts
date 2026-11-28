import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { OpaqueSecretRef, SecretIntent } from '../../packages/tenant-core/src/model/secret-intent.js';
import type { SecretIntentUnitOfWork } from '../../packages/tenant-core/src/ports/secret-intent.js';
import { SecretIntentService, type PrepareSecretIntentCommand } from '../../packages/tenant-core/src/application/secret-intent.js';

const actor: TenantContext = {
  subjectId: 'secret-admin', sessionRef: 'secret-session', identityVersion: 1,
  verifiedAt: '2026-11-20T00:00:00.000Z', selectedTenantId: null,
};

test('secret intent prepare keeps the owner snapshot across asynchronous owner-version lookup', async () => {
  let continueVersionLookup!: () => void;
  let versionLookupStarted!: () => void;
  const versionLookup = new Promise<void>(resolve => { continueVersionLookup = resolve; });
  const started = new Promise<void>(resolve => { versionLookupStarted = resolve; });
  const mutableOwner = { kind: 'THIRD_PARTY_MAPPING' as const, id: 'owner-a', slot: 'credential' };
  const command: PrepareSecretIntentCommand = { owner: mutableOwner, operation: 'PUT', providerId: 'store-a' };
  const ownerVersionReads: string[] = [];
  const ownerReads: string[] = [];
  let persistedOwner: string | undefined;
  let auditedOwner: string | undefined;
  const scope = {
    identities: { async verifyIdentity() {} },
    management: { async checkPlatform() {} },
    bindings: {
      async getOwnerVersion(owner: { id: string }) {
        ownerVersionReads.push(owner.id);
        versionLookupStarted();
        await versionLookup;
        return 7;
      },
      async get(owner: { id: string }) { ownerReads.push(owner.id); return null; },
    },
    intents: {
      async findPending() { return null; },
      async create(intent: { owner: { id: string }; expectedOwnerVersion: number }) {
        persistedOwner = intent.owner.id;
        assert.equal(intent.expectedOwnerVersion, 7);
      },
    },
    async appendAudit() {},
    async appendOutbox(event: { payload: { ownerId: string } }) { auditedOwner = event.payload.ownerId; },
  } as never;
  const uow: SecretIntentUnitOfWork = { async transaction(work) { return work(scope); } };
  let nextId = 0;
  const service = new SecretIntentService(uow, () => `secret-id-${++nextId}`, { now: () => '2026-11-20T00:00:00.000Z' });

  const pending = service.prepare(actor, command);
  await started;
  mutableOwner.id = 'owner-b';
  continueVersionLookup();
  await pending;

  assert.deepEqual(ownerVersionReads, ['owner-a']);
  assert.deepEqual(ownerReads, ['owner-a']);
  assert.equal(persistedOwner, 'owner-a');
  assert.equal(auditedOwner, 'owner-a');
});

test('secret intent prepare keeps the entry actor across asynchronous identity verification', async () => {
  let continueIdentityCheck!: () => void;
  let identityCheckStarted!: () => void;
  const identityCheck = new Promise<void>(resolve => { continueIdentityCheck = resolve; });
  const started = new Promise<void>(resolve => { identityCheckStarted = resolve; });
  const identitySubjects: string[] = [];
  const authorizedSubjects: string[] = [];
  const persistedSubjects: string[] = [];
  const auditedSubjects: string[] = [];
  const scope = {
    identities: { async verifyIdentity(got: TenantContext) { identitySubjects.push(got.subjectId); identityCheckStarted(); await identityCheck; } },
    management: { async checkPlatform(got: TenantContext) { authorizedSubjects.push(got.subjectId); } },
    bindings: { async getOwnerVersion() { return 1; }, async get() { return null; } },
    intents: {
      async findPending() { return null; },
      async create(intent: { actor: { subjectId: string } }) { persistedSubjects.push(intent.actor.subjectId); },
    },
    async appendAudit(event: { actorId: string }) { auditedSubjects.push(event.actorId); },
    async appendOutbox() {},
  } as never;
  const service = new SecretIntentService({ async transaction(work) { return work(scope); } },
    () => 'secret-actor-snapshot', { now: () => '2026-11-20T00:00:00.000Z' });
  const mutableActor = { ...actor };
  const pending = service.prepare(mutableActor, {
    owner: { kind: 'THIRD_PARTY_MAPPING', id: 'owner-a', slot: 'credential' }, operation: 'PUT', providerId: 'store-a',
  });
  await started;
  mutableActor.subjectId = 'changed-during-identity-check';
  continueIdentityCheck();
  await pending;
  assert.deepEqual(identitySubjects, [actor.subjectId]);
  assert.deepEqual(authorizedSubjects, [actor.subjectId]);
  assert.deepEqual(persistedSubjects, [actor.subjectId]);
  assert.deepEqual(auditedSubjects, [actor.subjectId]);
});

test('public commitStored keeps the intent actor across asynchronous identity verification', async () => {
  let continueIdentityCheck!: () => void;
  let identityCheckStarted!: () => void;
  const identityCheck = new Promise<void>(resolve => { continueIdentityCheck = resolve; });
  const started = new Promise<void>(resolve => { identityCheckStarted = resolve; });
  const stored: SecretIntent = {
    id: 'intent-a', owner: { kind: 'THIRD_PARTY_MAPPING', id: 'owner-a', slot: 'credential' }, operation: 'PUT',
    expectedOwnerVersion: 1, actor: { subjectId: actor.subjectId, sessionRef: actor.sessionRef }, providerId: 'store-a',
    writeKey: 'intent-a:write', deleteKey: 'intent-a:delete', oldSecretRef: null, newSecretRef: 'vault-ref-a' as OpaqueSecretRef,
    writeReceiptRef: null, deleteReceiptRef: null, cleanupTarget: null, state: 'STORED', resumeState: null, version: 2,
    createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
  };
  const identitySubjects: string[] = [];
  const authorizedSubjects: string[] = [];
  const auditedSubjects: string[] = [];
  const scope = {
    identities: { async verifyIdentity(got: TenantContext) { identitySubjects.push(got.subjectId); identityCheckStarted(); await identityCheck; } },
    management: { async checkPlatform(got: TenantContext) { authorizedSubjects.push(got.subjectId); } },
    bindings: { async getOwnerVersion() { return 2; } },
    intents: {
      async get() { return stored; },
      async compareAndSet() {},
    },
    async appendAudit(event: { actorId: string }) { auditedSubjects.push(event.actorId); },
    async appendOutbox() {},
  } as never;
  const service = new SecretIntentService({ async transaction(work) { return work(scope); } },
    () => 'event-actor-snapshot', { now: () => '2026-11-20T00:00:01.000Z' });
  const mutableActor = { ...actor };
  const pending = service.commitStored(mutableActor, stored.id);
  await started;
  mutableActor.subjectId = 'changed-during-identity-check';
  continueIdentityCheck();
  await pending;
  assert.deepEqual(identitySubjects, [actor.subjectId]);
  assert.deepEqual(authorizedSubjects, [actor.subjectId]);
  assert.deepEqual(auditedSubjects, [actor.subjectId]);
});
