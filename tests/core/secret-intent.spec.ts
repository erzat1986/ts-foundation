import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { SecretIntent } from '../../packages/tenant-core/src/model/secret-intent.js';
import type { SecretStore } from '../../packages/tenant-core/src/ports/secret-intent.js';
import { transitionSecretIntent } from '../../packages/tenant-core/src/policies/secret-intent.js';

const transitionAt = '2026-11-18T01:02:03.000Z';
const transition = (snapshot: SecretIntent, state: SecretIntent['state']) =>
  transitionSecretIntent(snapshot, state, transitionAt);

const intent = (overrides: Partial<SecretIntent> = {}): SecretIntent => ({
  id: 'intent-1', owner: { kind: 'THIRD_PARTY_MAPPING', id: 'mapping-1', slot: 'credential' },
  operation: 'PUT', expectedOwnerVersion: 1, actor: { subjectId: 'subject-1', sessionRef: 'session-1' },
  providerId: 'vault-main', writeKey: 'intent-1:write', deleteKey: 'intent-1:delete',
  oldSecretRef: null, newSecretRef: null, writeReceiptRef: null, deleteReceiptRef: null, cleanupTarget: null,
  state: 'PREPARED', resumeState: null, version: 1, createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z', ...overrides,
} as SecretIntent);

test('secret intent transitions reject unknown states and operation-incompatible steps', () => {
  assert.throws(() => transition(intent(), 'MYSTERY' as never), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => transition(intent(), 'COMPLETE'), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => transition(intent({ operation: 'DELETE' }), 'WRITE_UNKNOWN'), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => transition(intent(), 'STORE_DELETED'), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('secret intent transitions preserve the exact state needed after reauthorization', () => {
  const unknown = transition(intent(), 'WRITE_UNKNOWN');
  assert.equal(unknown.state, 'WRITE_UNKNOWN');
  assert.equal(unknown.resumeState, null);
  assert.equal(unknown.version, 2);
  assert.equal(unknown.updatedAt, transitionAt);

  const blocked = transition(unknown, 'BLOCKED_AUTH');
  assert.equal(blocked.state, 'BLOCKED_AUTH');
  assert.equal(blocked.resumeState, 'WRITE_UNKNOWN');

  const resumed = transition(blocked, 'WRITE_UNKNOWN');
  assert.equal(resumed.state, 'WRITE_UNKNOWN');
  assert.equal(resumed.resumeState, null);
  assert.equal(resumed.version, 4);
});

test('secret cleanup states require an explicit old or orphan reference target', () => {
  const stored = intent({ state: 'STORED', newSecretRef: 'opaque-new-ref' as SecretIntent['newSecretRef'], version: 3 });
  assert.throws(() => transition(stored, 'CLEANUP_PENDING'), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
  const orphanCleanup = transition({ ...stored, cleanupTarget: 'NEW_REF' } as unknown as SecretIntent, 'CLEANUP_PENDING');
  assert.equal(orphanCleanup.cleanupTarget, 'NEW_REF');
  const blocked = transition(orphanCleanup, 'BLOCKED_AUTH');
  assert.equal(blocked.resumeState, 'CLEANUP_PENDING');
  assert.equal(transition(blocked, 'CLEANUP_PENDING').cleanupTarget, 'NEW_REF');
  assert.throws(() => transition(orphanCleanup, 'COMPLETE'), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
  const deleteUnknown = transition(orphanCleanup, 'DELETE_UNKNOWN');
  assert.throws(() => transition(deleteUnknown, 'COMPLETE'), /INVALID_INPUT/);
  assert.equal(transitionSecretIntent(deleteUnknown, 'COMPLETE', deleteUnknown.updatedAt, 'CONFIRMED_CLEANUP').cleanupTarget, null);

  const rotate = intent({ operation: 'ROTATE', oldSecretRef: 'opaque-old-ref' as SecretIntent['oldSecretRef'],
    newSecretRef: 'opaque-new-ref' as SecretIntent['newSecretRef'], state: 'DB_COMMITTED', version: 4 });
  assert.equal(transition({ ...rotate, cleanupTarget: 'OLD_REF' } as unknown as SecretIntent, 'CLEANUP_PENDING').cleanupTarget, 'OLD_REF');
  assert.throws(() => transition({ ...stored, cleanupTarget: 'OLD_REF' } as unknown as SecretIntent, 'CLEANUP_PENDING'), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('persisted blocked intents cannot resume to a state from another operation', () => {
  assert.throws(() => transition(intent({ operation: 'DELETE', state: 'BLOCKED_AUTH', resumeState: 'WRITE_UNKNOWN' }), 'WRITE_UNKNOWN'),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.throws(() => transition(intent({ state: 'BLOCKED_AUTH', resumeState: null }), 'PREPARED'),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('authorization can block before cleanup or finalization and then resume the exact state', () => {
  for (const snapshot of [
    intent({ operation: 'ROTATE', state: 'DB_COMMITTED', oldSecretRef: 'opaque-old' as SecretIntent['oldSecretRef'], newSecretRef: 'opaque-new' as SecretIntent['newSecretRef'] }),
    intent({ operation: 'DELETE', state: 'DB_COMMITTED', oldSecretRef: 'opaque-old' as SecretIntent['oldSecretRef'] }),
  ]) {
    const blocked = transition(snapshot, 'BLOCKED_AUTH');
    assert.equal(blocked.resumeState, 'DB_COMMITTED');
    assert.equal(transition(blocked, 'DB_COMMITTED').state, 'DB_COMMITTED');
  }
});

test('rotation keeps the old-reference cleanup target while authorization is blocked and after resume', () => {
  const committed = intent({ operation: 'ROTATE', state: 'DB_COMMITTED',
    oldSecretRef: 'opaque-old-ref' as NonNullable<SecretIntent['oldSecretRef']>,
    newSecretRef: 'opaque-new-ref' as NonNullable<SecretIntent['newSecretRef']>, cleanupTarget: 'OLD_REF' });
  const blocked = transition(committed, 'BLOCKED_AUTH');
  assert.equal(blocked.resumeState, 'DB_COMMITTED');
  assert.equal(blocked.cleanupTarget, 'OLD_REF');
  const resumed = transition(blocked, 'DB_COMMITTED');
  assert.equal(resumed.cleanupTarget, 'OLD_REF');
  assert.equal(transition(resumed, 'DELETE_UNKNOWN').cleanupTarget, 'OLD_REF');
});

test('secret state transitions require the reference involved in the operation', () => {
  assert.throws(() => transition(intent({ operation: 'DELETE' }), 'DELETE_UNKNOWN'), /INVALID_INPUT/);
  assert.throws(() => transition(intent(), 'STORED'), /INVALID_INPUT/);
  assert.throws(() => transition(intent({ state: 'STORED' }), 'DB_COMMITTED'), /INVALID_INPUT/);
  assert.throws(() => transition(intent({ operation: 'DELETE', state: 'DELETE_UNKNOWN' }), 'STORE_DELETED'), /INVALID_INPUT/);
});

test('secret state transition rejects malformed nested identity fields with a domain error', () => {
  for (const snapshot of [intent({owner:null as never}), intent({actor:null as never}),
    intent({owner:{kind:'DATASOURCE_SOURCE',id:'',slot:'credential'}})]) {
    assert.throws(() => transition(snapshot, 'WRITE_UNKNOWN'), /INVALID_INPUT/);
  }
});

test('rotation can enter cleanup only when an old reference exists', () => {
  const committed = intent({ operation: 'ROTATE', state: 'DB_COMMITTED', oldSecretRef: 'opaque-old' as NonNullable<SecretIntent['oldSecretRef']>, cleanupTarget: 'OLD_REF' });
  assert.equal(transition(committed, 'CLEANUP_PENDING').state, 'CLEANUP_PENDING');
  assert.equal(transition(intent({ operation: 'ROTATE', state: 'DB_COMMITTED' }), 'COMPLETE').state, 'COMPLETE');
  assert.throws(() => transition(intent({ operation: 'ROTATE', state: 'DB_COMMITTED', oldSecretRef: null }), 'CLEANUP_PENDING'),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

type AssertFalse<T extends false> = T;
type AssertNever<T extends never> = T;
type SecretStoreHasNoRead = AssertFalse<'read' extends keyof SecretStore ? true : false>;
type IntentHasNoSecretPayload = AssertFalse<Extract<keyof SecretIntent, 'secret' | 'secretValue' | 'ciphertext' | 'hash'> extends never ? false : true>;
type CleanupNoEffectRequiresTarget = AssertNever<Extract<SecretIntent, { readonly cleanupTarget: null; readonly cleanupNoEffect: true }>>;
type CleanupNoEffectCannotBeFalse = AssertFalse<false extends SecretIntent['cleanupNoEffect'] ? true : false>;
const publicSurfaceSafetyChecks: [SecretStoreHasNoRead, IntentHasNoSecretPayload] = [false, false];

test('secret ports expose no read operation or persisted secret payload', () => {
  assert.deepEqual(publicSurfaceSafetyChecks, [false, false]);
});

test('cleanup no-effect metadata is only representable with an active cleanup target', () => {
  const noInvalidPair: CleanupNoEffectRequiresTarget = undefined as never;
  const noFalseFlag: CleanupNoEffectCannotBeFalse = false;
  assert.deepEqual([noInvalidPair, noFalseFlag], [undefined, false]);
});

test('state transitions do not carry unexpected payload properties into the persisted snapshot', () => {
  const polluted = { ...intent(), secretValue: 'must-not-propagate' } as unknown as SecretIntent;
  const next = transition(polluted, 'WRITE_UNKNOWN');
  assert.equal('secretValue' in next, false);
});

test('state transition rejects an invalid timestamp', () => {
  assert.throws(() => transitionSecretIntent(intent(), 'WRITE_UNKNOWN', 'not-a-time'), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('state transition rejects parseable but noncanonical timestamps', () => {
  for (const value of ['2026-11-18', '2026-11-18T08:02:03+08:00']) {
    assert.throws(() => transitionSecretIntent(intent(), 'WRITE_UNKNOWN', value), (error: unknown) =>
      error instanceof TenantError && error.code === 'INVALID_INPUT');
  }
});

test('state transition rejects an audit timestamp older than the persisted intent', () => {
  assert.throws(() => transitionSecretIntent(intent(), 'WRITE_UNKNOWN', '2026-11-17T01:02:03.000Z'), (error: unknown) =>
    error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('state transition rejects malformed persisted intent identity and references', () => {
  const invalid = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';
  for (const malformed of [
    { ...intent(), deleteKey: '' },
    { ...intent(), providerId: '' },
    { ...intent(), expectedOwnerVersion: 0 },
    { ...intent(), writeReceiptRef: ' ' },
    { ...intent(), createdAt: 'not-a-time' },
  ]) {
    assert.throws(() => transitionSecretIntent(malformed as unknown as SecretIntent, 'WRITE_UNKNOWN', transitionAt), invalid);
  }
});

test('cleanup targets are limited to compatible cleanup states and references', () => {
  const stored = intent({ state: 'STORED', newSecretRef: 'opaque-new' as NonNullable<SecretIntent['newSecretRef']>, cleanupTarget: 'NEW_REF' });
  assert.throws(() => transition(stored, 'DB_COMMITTED'), /INVALID_INPUT/);
  assert.throws(() => transition(stored, 'BLOCKED_AUTH'), /INVALID_INPUT/);
  const pending = transition(stored, 'CLEANUP_PENDING');
  assert.throws(() => transition({ ...pending, newSecretRef: null } as unknown as SecretIntent, 'DELETE_UNKNOWN'), /INVALID_INPUT/);
  assert.throws(() => transition({ ...pending, cleanupTarget: 'OLD_REF' } as unknown as SecretIntent, 'DELETE_UNKNOWN'), /INVALID_INPUT/);
});

test('cleanup no-effect is recorded only from explicit confirmation and only with a cleanup target', () => {
  const pending = transition({ ...intent({ state: 'STORED', newSecretRef: 'opaque-new' as SecretIntent['newSecretRef'] }),
    cleanupTarget: 'NEW_REF' } as unknown as SecretIntent, 'CLEANUP_PENDING');
  const deleting = transition(pending, 'DELETE_UNKNOWN');
  assert.throws(() => transition(deleting, 'CLEANUP_PENDING'), /INVALID_INPUT/);
  const confirmedNoEffect = transitionSecretIntent(deleting, 'CLEANUP_PENDING', transitionAt, 'CONFIRMED_NO_EFFECT');
  assert.equal(confirmedNoEffect.cleanupNoEffect, true);
  assert.equal(confirmedNoEffect.deleteReceiptRef, null, 'the public receipt contract permits a null provider receipt reference');
  const missingTargetReference = { ...pending, cleanupNoEffect: true, newSecretRef: null } as unknown as SecretIntent;
  assert.throws(() => transition(missingTargetReference, 'DELETE_UNKNOWN'), /INVALID_INPUT/);
  const explicitRetry = transitionSecretIntent(confirmedNoEffect, 'DELETE_UNKNOWN', transitionAt, 'CONFIRMED_NO_EFFECT');
  assert.equal(explicitRetry.cleanupNoEffect, undefined);
  assert.throws(() => transition(intent({ cleanupTarget: 'NEW_REF', cleanupNoEffect: true }), 'WRITE_UNKNOWN'), /INVALID_INPUT/);
});
