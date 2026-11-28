import { TenantError } from '../model/error.js';
import type { SecretIntent, SecretIntentState } from '../model/secret-intent.js';

const STATES: readonly SecretIntentState[] = [
  'PREPARED', 'WRITE_UNKNOWN', 'STORED', 'DELETE_UNKNOWN', 'STORE_DELETED', 'DB_COMMITTED',
  'CLEANUP_PENDING', 'BLOCKED_AUTH', 'CONFLICT', 'FAILED', 'COMPLETE',
];

const WRITE_TRANSITIONS: Readonly<Record<string, readonly SecretIntentState[]>> = {
  PREPARED: ['WRITE_UNKNOWN', 'STORED', 'BLOCKED_AUTH', 'CONFLICT', 'FAILED'],
  WRITE_UNKNOWN: ['STORED', 'BLOCKED_AUTH', 'CONFLICT', 'FAILED'],
  STORED: ['DB_COMMITTED', 'CLEANUP_PENDING', 'BLOCKED_AUTH', 'CONFLICT'],
  DB_COMMITTED: ['CLEANUP_PENDING', 'DELETE_UNKNOWN', 'COMPLETE', 'BLOCKED_AUTH'],
  CLEANUP_PENDING: ['DELETE_UNKNOWN', 'COMPLETE', 'BLOCKED_AUTH'],
  DELETE_UNKNOWN: ['CLEANUP_PENDING', 'COMPLETE', 'BLOCKED_AUTH'],
};
const DELETE_TRANSITIONS: Readonly<Record<string, readonly SecretIntentState[]>> = {
  PREPARED: ['DELETE_UNKNOWN', 'STORE_DELETED', 'BLOCKED_AUTH', 'CONFLICT', 'FAILED'],
  DELETE_UNKNOWN: ['STORE_DELETED', 'BLOCKED_AUTH', 'FAILED'],
  STORE_DELETED: ['DB_COMMITTED', 'BLOCKED_AUTH', 'CONFLICT'],
  DB_COMMITTED: ['COMPLETE', 'BLOCKED_AUTH'],
};

function isState(value: unknown): value is SecretIntentState {
  return typeof value === 'string' && STATES.includes(value as SecretIntentState);
}

function copyIntent(
  intent: SecretIntent,
  state: SecretIntentState,
  resumeState: SecretIntent['resumeState'],
  updatedAt: string,
  evidence?: 'CONFIRMED_CLEANUP' | 'CONFIRMED_NO_EFFECT',
): SecretIntent {
  const effectiveState = resumeState ?? state;
  const cleanupTarget = state === 'COMPLETE' ? null : intent.cleanupTarget;
  const requiresCleanup = intent.operation !== 'DELETE'
    && (effectiveState === 'CLEANUP_PENDING' || effectiveState === 'DELETE_UNKNOWN');
  const retainsRotationTarget = intent.operation === 'ROTATE' && effectiveState === 'DB_COMMITTED'
    && cleanupTarget === 'OLD_REF' && hasValidCleanupTarget(intent);
  if (requiresCleanup && !hasValidCleanupTarget(intent) || cleanupTarget !== null && !requiresCleanup && !retainsRotationTarget) {
    throw new TenantError('INVALID_INPUT');
  }
  const recordsNoEffect = cleanupTarget !== null && effectiveState === 'CLEANUP_PENDING'
    && (intent.cleanupNoEffect === true || evidence === 'CONFIRMED_NO_EFFECT');
  let cleanupFields;
  if (cleanupTarget === null) cleanupFields = { cleanupTarget: null };
  else if (recordsNoEffect) {
    if (!hasValidCleanupTarget(intent)) throw new TenantError('INVALID_INPUT');
    cleanupFields = intent.cleanupTarget === 'NEW_REF'
      ? { cleanupTarget: 'NEW_REF' as const, cleanupNoEffect: true as const, newSecretRef: intent.newSecretRef }
      : { cleanupTarget: 'OLD_REF' as const, cleanupNoEffect: true as const, oldSecretRef: intent.oldSecretRef };
  } else if (cleanupTarget === 'NEW_REF') {
    if (intent.newSecretRef === null) throw new TenantError('INVALID_INPUT');
    cleanupFields = { cleanupTarget: 'NEW_REF' as const, newSecretRef: intent.newSecretRef };
  } else if (cleanupTarget === 'OLD_REF') {
    if (intent.oldSecretRef === null) throw new TenantError('INVALID_INPUT');
    cleanupFields = { cleanupTarget: 'OLD_REF' as const, oldSecretRef: intent.oldSecretRef };
  } else cleanupFields = { cleanupTarget: null };
  return {
    id: intent.id,
    owner: { kind: intent.owner.kind, id: intent.owner.id, slot: intent.owner.slot },
    operation: intent.operation,
    expectedOwnerVersion: intent.expectedOwnerVersion,
    actor: { subjectId: intent.actor.subjectId, sessionRef: intent.actor.sessionRef },
    providerId: intent.providerId,
    writeKey: intent.writeKey,
    deleteKey: intent.deleteKey,
    oldSecretRef: intent.oldSecretRef,
    newSecretRef: intent.newSecretRef,
    writeReceiptRef: intent.writeReceiptRef,
    deleteReceiptRef: intent.deleteReceiptRef,
    ...cleanupFields,
    state,
    resumeState,
    version: intent.version + 1,
    createdAt: intent.createdAt,
    updatedAt,
  };
}

/** 纯状态策略：未知状态、非法转移与版本溢出均拒绝，不做隐式恢复。 */
export function transitionSecretIntent(
  intent: SecretIntent,
  nextState: SecretIntentState,
  updatedAt: string,
  evidence?: 'CONFIRMED_CLEANUP' | 'CONFIRMED_NO_EFFECT',
): SecretIntent {
  if (!isValidSecretIntent(intent) || !isState(nextState)
    || !intent.owner || !intent.actor
    || !['THIRD_PARTY_MAPPING', 'DATASOURCE_SOURCE'].includes(intent.owner.kind)
    || !validText(intent.owner.id) || !validText(intent.owner.slot)
    || !validText(intent.actor.subjectId) || !validText(intent.actor.sessionRef)
    || (intent.operation !== 'PUT' && intent.operation !== 'ROTATE' && intent.operation !== 'DELETE')
    || intent.cleanupNoEffect === true && !(intent.state === 'CLEANUP_PENDING' ||
      intent.state === 'BLOCKED_AUTH' && intent.resumeState === 'CLEANUP_PENDING')
    || intent.cleanupNoEffect === true && intent.cleanupTarget === null
    || !Number.isSafeInteger(intent.version) || intent.version < 1 || intent.version >= Number.MAX_SAFE_INTEGER
    // 规范化UTC毫秒时间戳定宽，可用字典序判断时间先后。
    || !isCanonicalTimestamp(updatedAt) || updatedAt < intent.updatedAt) {
    throw new TenantError('INVALID_INPUT');
  }

  const transitions = intent.operation === 'DELETE' ? DELETE_TRANSITIONS : WRITE_TRANSITIONS;
  if (nextState === 'STORED' || nextState === 'DB_COMMITTED' || nextState === 'STORE_DELETED' ||
      (intent.operation === 'DELETE' && nextState === 'DELETE_UNKNOWN')) {
    const ref = intent.operation === 'DELETE' ? intent.oldSecretRef : intent.newSecretRef;
    if (typeof ref !== 'string' || ref.length === 0 || ref.length > 2048 || ref.trim() !== ref) {
      throw new TenantError('INVALID_INPUT');
    }
  }
  if (intent.state === 'BLOCKED_AUTH') {
    if (!intent.resumeState || !isState(intent.resumeState) || nextState !== intent.resumeState
      || !transitions[intent.resumeState]?.includes('BLOCKED_AUTH')) {
      throw new TenantError('INVALID_INPUT');
    }
    return copyIntent(intent, nextState, null, updatedAt, evidence);
  }

  const allowed = transitions[intent.state] ?? [];
  if (!allowed.includes(nextState)) throw new TenantError('INVALID_INPUT');
  if (intent.operation === 'ROTATE' && intent.state === 'DB_COMMITTED'
    && nextState === 'CLEANUP_PENDING' && intent.oldSecretRef === null) {
    throw new TenantError('INVALID_INPUT');
  }
  if (intent.operation === 'ROTATE' && intent.state === 'DB_COMMITTED'
    && nextState === 'COMPLETE' && intent.oldSecretRef !== null) {
    throw new TenantError('INVALID_INPUT');
  }
  if (nextState === 'CLEANUP_PENDING') {
    const cleanupNewRef = intent.state === 'STORED' && intent.cleanupTarget === 'NEW_REF'
      && intent.newSecretRef !== null && intent.operation !== 'DELETE';
    const cleanupOldRef = intent.state === 'DB_COMMITTED' && intent.cleanupTarget === 'OLD_REF'
      && intent.oldSecretRef !== null && intent.operation === 'ROTATE';
    const retryCleanup = intent.state === 'DELETE_UNKNOWN' && intent.cleanupTarget !== null && intent.operation !== 'DELETE';
    if (!cleanupNewRef && !cleanupOldRef && !retryCleanup) throw new TenantError('INVALID_INPUT');
    if (retryCleanup && evidence !== 'CONFIRMED_NO_EFFECT') throw new TenantError('INVALID_INPUT');
  }
  if (nextState === 'DELETE_UNKNOWN' && intent.operation !== 'DELETE') {
    if (intent.cleanupNoEffect === true && !(intent.state === 'CLEANUP_PENDING' && evidence === 'CONFIRMED_NO_EFFECT')) {
      throw new TenantError('INVALID_INPUT');
    }
    const cleanupOldRef = intent.state === 'DB_COMMITTED' && intent.cleanupTarget === 'OLD_REF'
      && intent.operation === 'ROTATE' && intent.oldSecretRef !== null;
    const cleanupPending = intent.state === 'CLEANUP_PENDING' && intent.cleanupTarget !== null;
    if (!cleanupOldRef && !cleanupPending) throw new TenantError('INVALID_INPUT');
  }
  if (nextState === 'COMPLETE' && intent.state === 'CLEANUP_PENDING' && intent.cleanupNoEffect !== true) {
    throw new TenantError('INVALID_INPUT');
  }
  if (nextState === 'COMPLETE' && intent.operation !== 'DELETE' && (intent.state === 'DELETE_UNKNOWN'
      || (intent.state === 'CLEANUP_PENDING' && intent.cleanupNoEffect === true))
    && (!hasValidCleanupTarget(intent) || evidence !== 'CONFIRMED_CLEANUP')) {
    throw new TenantError('INVALID_INPUT');
  }
  let resumeState: SecretIntent['resumeState'] = null;
  if (nextState === 'BLOCKED_AUTH') {
    if (intent.state === 'CONFLICT' || intent.state === 'FAILED' || intent.state === 'COMPLETE') {
      throw new TenantError('INVALID_INPUT');
    }
    resumeState = intent.state;
  }

  return copyIntent(intent, nextState, resumeState, updatedAt, evidence);
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
  try { return new Date(value).toISOString() === value; } catch { return false; }
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function isValidSecretIntent(value: unknown): value is SecretIntent {
  try {
    const intent = readDataRecord(value, [
      'id', 'owner', 'operation', 'expectedOwnerVersion', 'actor', 'providerId', 'writeKey', 'deleteKey',
      'oldSecretRef', 'newSecretRef', 'writeReceiptRef', 'deleteReceiptRef', 'state', 'resumeState',
      'version', 'createdAt', 'updatedAt', 'cleanupTarget', 'cleanupNoEffect',
    ], ['cleanupNoEffect'], true);
    if (!intent || !validText(intent.id) || intent.id.length > 200
      || (intent.operation !== 'PUT' && intent.operation !== 'ROTATE' && intent.operation !== 'DELETE')
      || !Number.isSafeInteger(intent.expectedOwnerVersion) || (intent.expectedOwnerVersion as number) < 1
      || !validText(intent.providerId) || intent.providerId.length > 200
      || intent.writeKey !== `${intent.id}:write` || !validText(intent.deleteKey) || intent.deleteKey.length > 200
      || !validOptionalReference(intent.oldSecretRef) || !validOptionalReference(intent.newSecretRef)
      || !validOptionalReference(intent.writeReceiptRef) || !validOptionalReference(intent.deleteReceiptRef)
      || !isState(intent.state) || !Number.isSafeInteger(intent.version) || (intent.version as number) < 1
      || (intent.version as number) >= Number.MAX_SAFE_INTEGER
      || !isCanonicalTimestamp(intent.createdAt) || !isCanonicalTimestamp(intent.updatedAt)) return false;

    const owner = readDataRecord(intent.owner, ['kind', 'id', 'slot']);
    const actor = readDataRecord(intent.actor, ['subjectId', 'sessionRef']);
    if (!owner || !actor || !['THIRD_PARTY_MAPPING', 'DATASOURCE_SOURCE'].includes(String(owner.kind))
      || !validText(owner.id) || owner.id.length > 200 || !validText(owner.slot) || owner.slot.length > 200
      || !validText(actor.subjectId) || actor.subjectId.length > 200
      || !validText(actor.sessionRef) || actor.sessionRef.length > 200) return false;

    const cleanupTarget = intent.cleanupTarget;
    if (cleanupTarget !== null && cleanupTarget !== 'NEW_REF' && cleanupTarget !== 'OLD_REF') return false;
    if (intent.cleanupNoEffect !== undefined && intent.cleanupNoEffect !== true) return false;
    if (cleanupTarget === null && intent.cleanupNoEffect === true) return false;
    if (cleanupTarget === 'NEW_REF' && (intent.operation === 'DELETE' || !validOptionalReference(intent.newSecretRef) || intent.newSecretRef === null)) return false;
    if (cleanupTarget === 'OLD_REF' && (intent.operation !== 'ROTATE' || !validOptionalReference(intent.oldSecretRef) || intent.oldSecretRef === null)) return false;
    if (intent.cleanupNoEffect === true && !(intent.state === 'CLEANUP_PENDING'
      || intent.state === 'BLOCKED_AUTH' && intent.resumeState === 'CLEANUP_PENDING')) return false;

    if (intent.state === 'BLOCKED_AUTH') {
      const transitions = intent.operation === 'DELETE' ? DELETE_TRANSITIONS : WRITE_TRANSITIONS;
      if (!intent.resumeState || !isState(intent.resumeState) || !transitions[intent.resumeState]?.includes('BLOCKED_AUTH')) return false;
    } else if (intent.resumeState !== null) return false;
    return true;
  } catch { return false; }
}

function readDataRecord(value: unknown, keys: readonly string[], optional: readonly string[] = [], allowUnknown = false): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const ownKeys = Reflect.ownKeys(value);
  if (!allowUnknown && ownKeys.some(key => typeof key !== 'string' || !keys.includes(key))) return null;
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) {
      if (optional.includes(key)) continue;
      return null;
    }
    if (!('value' in descriptor) || !descriptor.enumerable) return null;
    result[key] = descriptor.value;
  }
  return result;
}

function validOptionalReference(value: unknown): boolean {
  return value === null || validText(value) && value.length <= 2048;
}

function hasValidCleanupTarget(intent: SecretIntent): intent is SecretIntent & (
  { readonly cleanupTarget: 'NEW_REF'; readonly newSecretRef: NonNullable<SecretIntent['newSecretRef']> }
  | { readonly cleanupTarget: 'OLD_REF'; readonly oldSecretRef: NonNullable<SecretIntent['oldSecretRef']> }
) {
  return (intent.cleanupTarget === 'NEW_REF' && intent.operation !== 'DELETE'
      && validText(intent.newSecretRef) && intent.newSecretRef.length <= 2048)
    || (intent.cleanupTarget === 'OLD_REF' && intent.operation === 'ROTATE'
      && validText(intent.oldSecretRef) && intent.oldSecretRef.length <= 2048);
}
