import type { SecretIntent } from '@ts-foundation/tenant-core';

declare const cleanupBase: Omit<SecretIntent, 'cleanupTarget' | 'cleanupNoEffect' | 'newSecretRef' | 'oldSecretRef'>;
declare const newCleanupRef: NonNullable<SecretIntent['newSecretRef']>;
declare const oldCleanupRef: NonNullable<SecretIntent['oldSecretRef']>;

const validNewCleanupNoEffect: SecretIntent = { ...cleanupBase, newSecretRef: newCleanupRef, oldSecretRef: null,
  cleanupTarget: 'NEW_REF', cleanupNoEffect: true };
const validOldCleanupNoEffect: SecretIntent = { ...cleanupBase, newSecretRef: null, oldSecretRef: oldCleanupRef,
  cleanupTarget: 'OLD_REF', cleanupNoEffect: true };
const validNewCleanup: SecretIntent = { ...cleanupBase, newSecretRef: newCleanupRef, oldSecretRef: null, cleanupTarget: 'NEW_REF' };
const validOldCleanup: SecretIntent = { ...cleanupBase, newSecretRef: null, oldSecretRef: oldCleanupRef, cleanupTarget: 'OLD_REF' };
// @ts-expect-error NEW_REF cleanup evidence cannot exist without its matching secret reference.
const invalidNewCleanupNoEffect: SecretIntent = { ...cleanupBase, newSecretRef: null, oldSecretRef: null,
  cleanupTarget: 'NEW_REF', cleanupNoEffect: true };
// @ts-expect-error OLD_REF cleanup evidence cannot exist without its matching secret reference.
const invalidOldCleanupNoEffect: SecretIntent = { ...cleanupBase, newSecretRef: null, oldSecretRef: null,
  cleanupTarget: 'OLD_REF', cleanupNoEffect: true };
// @ts-expect-error NEW_REF cleanup must carry the reference to be deleted.
const invalidNewCleanup: SecretIntent = { ...cleanupBase, newSecretRef: null, oldSecretRef: null, cleanupTarget: 'NEW_REF' };
// @ts-expect-error OLD_REF cleanup must carry the reference to be deleted.
const invalidOldCleanup: SecretIntent = { ...cleanupBase, newSecretRef: null, oldSecretRef: null, cleanupTarget: 'OLD_REF' };
void [validNewCleanupNoEffect, validOldCleanupNoEffect, validNewCleanup, validOldCleanup,
  invalidNewCleanupNoEffect, invalidOldCleanupNoEffect, invalidNewCleanup, invalidOldCleanup];
