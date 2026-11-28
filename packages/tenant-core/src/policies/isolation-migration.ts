import { TenantError } from '../model/error.js';
import type { IsolationMigration, IsolationMigrationEvent, IsolationMigrationInput, IsolationMigrationState } from '../model/isolation-migration.js';

const MAX_ID_LENGTH = 128;
const ID = /^[A-Za-z0-9._:-]+$/;
const isValidId = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= MAX_ID_LENGTH && ID.test(value);
const isCanonicalTime = (value: unknown): value is string => typeof value === 'string'
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const fail = (): never => { throw new TenantError('INVALID_INPUT'); };

export function createIsolationMigration(input: IsolationMigrationInput): IsolationMigration {
  if (!input || typeof input !== 'object' || !isValidId(input.id) || !isValidId(input.tenantId)
    || !isCanonicalTime(input.createdAt) || !Array.isArray(input.routeSnapshots) || !input.routeSnapshots.length
    || !Array.isArray(input.datasetIds) || !input.datasetIds.length
    || (input.sourceIsolationMode === undefined) !== (input.targetIsolationMode === undefined)
    || (input.targetIsolationMode === undefined) !== (input.expectedTenantVersion === undefined)
    || input.sourceIsolationMode !== undefined && !['SHARED','DEDICATED'].includes(input.sourceIsolationMode)
    || input.targetIsolationMode !== undefined && !['SHARED','DEDICATED'].includes(input.targetIsolationMode)
    || input.expectedTenantVersion !== undefined && (!Number.isSafeInteger(input.expectedTenantVersion) || input.expectedTenantVersion < 1)) return fail();

  const routeIds = new Set<string>();
  const bindingIds = new Set<string>();
  const routes = input.routeSnapshots.map(route => {
    if (!route || typeof route !== 'object' || !isValidId(route.bindingId) || !isValidId(route.routeId)
      || !isValidId(route.tenantId) || route.tenantId !== input.tenantId || !isValidId(route.moduleId)
      || !isValidId(route.alias) || !isValidId(route.sourceId) || !isValidId(route.targetSourceId)
      || route.sourceId === route.targetSourceId || !Number.isSafeInteger(route.bindingVersion) || route.bindingVersion < 1
      || route.bindingVersion > Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(route.version) || route.version < 1
      || route.version > 2_147_483_647 || routeIds.has(route.routeId) || bindingIds.has(route.bindingId)) return fail();
    routeIds.add(route.routeId);
    bindingIds.add(route.bindingId);
    return Object.freeze({
      bindingId: route.bindingId, routeId: route.routeId, tenantId: route.tenantId,
      moduleId: route.moduleId, alias: route.alias, sourceId: route.sourceId,
      targetSourceId: route.targetSourceId, bindingVersion: route.bindingVersion, version: route.version,
    });
  });
  const datasets = input.datasetIds.map(id => {
    if (!isValidId(id)) return fail();
    return id;
  });
  if (new Set(datasets).size !== datasets.length) return fail();

  return Object.freeze({
    id: input.id, tenantId: input.tenantId, routeSnapshots: Object.freeze(routes),
    datasetIds: Object.freeze(datasets),
    ...(input.sourceIsolationMode ? { sourceIsolationMode: input.sourceIsolationMode } : {}),
    ...(input.targetIsolationMode ? { targetIsolationMode: input.targetIsolationMode } : {}),
    ...(input.expectedTenantVersion !== undefined ? { expectedTenantVersion: input.expectedTenantVersion } : {}),
    state: 'REQUESTED', cursor: 0, version: 1,
    resumeState: null, createdAt: input.createdAt, updatedAt: input.createdAt,
  });
}

export function advanceIsolationMigration(
  current: IsolationMigration,
  event: IsolationMigrationEvent,
  updatedAt: string,
): IsolationMigration {
  if (!isValidIsolationMigrationSnapshot(current) || !isCanonicalTime(updatedAt) || updatedAt < current.updatedAt
    || !Number.isSafeInteger(current.version) || current.version >= 2_147_483_647) return fail();

  if (event === 'AUTHORIZATION_LOST') {
    if (current.state === 'COMPLETE' || current.state === 'ROLLED_BACK' || current.state === 'FAILED'
      || current.state === 'BLOCKED_AUTH') return conflict();
    const resumeState = current.state === 'UNKNOWN' ? current.resumeState : current.state;
    if (!resumeState || !isActive(resumeState)) return conflict();
    return replace(current, 'BLOCKED_AUTH', current.cursor, resumeState, updatedAt);
  }
  if (current.state === 'BLOCKED_AUTH' && event === 'AUTHORIZATION_RESTORED') {
    if (!current.resumeState) return fail();
    return replace(current, current.resumeState, current.cursor, null, updatedAt);
  }
  if (event === 'OUTCOME_UNKNOWN') {
    if (!isActive(current.state)) return conflict();
    return replace(current, 'UNKNOWN', current.cursor, current.state, updatedAt);
  }
  if (event === 'OPERATION_FAILED' || event === 'VERIFICATION_FAILED') {
    if (!isActive(current.state)) return conflict();
    return replace(current, 'FAILED', current.cursor, current.state, updatedAt);
  }
  if (current.state === 'FAILED' && event === 'FAILURE_RETRY_REQUESTED') {
    if (!current.resumeState || !isActive(current.resumeState)) return conflict();
    return replace(current, current.resumeState, current.cursor, null, updatedAt);
  }
  if (current.state === 'UNKNOWN') return conflict();

  const transitions: Partial<Record<IsolationMigrationState, Partial<Record<IsolationMigrationEvent, IsolationMigrationState>>>> = {
    REQUESTED: { WRITE_FROZEN: 'WRITE_FROZEN' },
    WRITE_FROZEN: { COPY_STARTED: 'COPYING' },
    ALL_FROZEN: { ROUTES_SWITCHED: 'SWITCHED' },
    SWITCHED: { TARGET_VERIFY_STARTED: 'VERIFYING_TARGET' },
    VERIFYING_TARGET: { TARGET_VERIFIED: 'UNFREEZING' },
    UNFREEZING: { UNFROZEN: 'COMPLETE' },
    COMPLETE: { ROLLBACK_REQUESTED: 'ROLLBACK_COPYING' },
    ROLLBACK_RESTORING: { ROLLBACK_ROUTES_RESTORED: 'ROLLED_BACK' },
  };
  const row = transitions[current.state];
  const next = row && Object.prototype.hasOwnProperty.call(row, event) ? row[event] : undefined;
  if (next) return replace(current, next, 0, null, updatedAt);
  if (current.state === 'COPYING' && event === 'DATASET_COPIED') return advanceCursor(current, 'COPYING', 'VERIFYING', updatedAt);
  if (current.state === 'VERIFYING' && event === 'DATASET_VERIFIED') return advanceCursor(current, 'VERIFYING', 'ALL_FROZEN', updatedAt);
  if (current.state === 'ROLLBACK_COPYING' && event === 'ROLLBACK_DATASET_COPIED') {
    if (current.cursor < 0 || current.cursor >= current.datasetIds.length) return conflict();
    return replace(current, 'ROLLBACK_VERIFYING', current.cursor, null, updatedAt);
  }
  if (current.state === 'ROLLBACK_VERIFYING' && event === 'ROLLBACK_DATASET_VERIFIED') {
    if (current.cursor < 0 || current.cursor >= current.datasetIds.length) return conflict();
    return current.cursor + 1 === current.datasetIds.length
      ? replace(current, 'ROLLBACK_RESTORING', 0, null, updatedAt)
      : replace(current, 'ROLLBACK_COPYING', current.cursor + 1, null, updatedAt);
  }
  return conflict();
}

function advanceCursor(current: IsolationMigration, state: 'COPYING' | 'VERIFYING', finalState: 'VERIFYING' | 'ALL_FROZEN', at: string): IsolationMigration {
  if (current.cursor < 0 || current.cursor >= current.datasetIds.length) return conflict();
  const cursor = current.cursor + 1;
  return replace(current, cursor === current.datasetIds.length ? finalState : state, cursor === current.datasetIds.length ? 0 : cursor, null, at);
}

function replace(current: IsolationMigration, state: IsolationMigrationState, cursor: number,
  resumeState: IsolationMigration['resumeState'], updatedAt: string): IsolationMigration {
  const next = Object.freeze({ ...current, state, cursor, resumeState, version: current.version + 1, updatedAt });
  if (!isValidIsolationMigrationSnapshot(next)) return fail();
  return next;
}

function isActive(state: IsolationMigrationState): state is Exclude<IsolationMigrationState, 'COMPLETE' | 'ROLLED_BACK' | 'BLOCKED_AUTH' | 'UNKNOWN' | 'FAILED'> {
  return ['REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED','VERIFYING_TARGET','UNFREEZING',
    'ROLLBACK_COPYING','ROLLBACK_VERIFYING','ROLLBACK_RESTORING'].includes(state);
}

export function isValidIsolationMigrationSnapshot(value: unknown): value is IsolationMigration {
  try {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as IsolationMigration;
    if (candidate.targetIsolationMode !== undefined && candidate.sourceIsolationMode === undefined) return false;
    const allowedStates: readonly string[] = [
      'REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED',
      'VERIFYING_TARGET','UNFREEZING','COMPLETE','ROLLBACK_COPYING','ROLLBACK_VERIFYING','ROLLBACK_RESTORING','ROLLED_BACK',
      'BLOCKED_AUTH','UNKNOWN','FAILED',
    ];
    if (!allowedStates.includes(candidate.state)) return false;
    const rebuilt = createIsolationMigration({
      id: candidate.id, tenantId: candidate.tenantId, routeSnapshots: candidate.routeSnapshots,
      datasetIds: candidate.datasetIds, createdAt: candidate.createdAt,
      ...(candidate.sourceIsolationMode ? { sourceIsolationMode: candidate.sourceIsolationMode } : {}),
      ...(candidate.targetIsolationMode ? { targetIsolationMode: candidate.targetIsolationMode } : {}),
      ...(candidate.expectedTenantVersion !== undefined ? { expectedTenantVersion: candidate.expectedTenantVersion } : {}),
    });
    const validVersion = Number.isSafeInteger(candidate.version) && candidate.version > 0 && candidate.version <= 2_147_483_647;
    const validResume = candidate.state === 'BLOCKED_AUTH' || candidate.state === 'UNKNOWN' || candidate.state === 'FAILED'
      ? candidate.resumeState !== null && isActive(candidate.resumeState)
      : candidate.resumeState === null;
    const cursorState = candidate.state === 'UNKNOWN' || candidate.state === 'BLOCKED_AUTH' || candidate.state === 'FAILED'
      ? candidate.resumeState : candidate.state;
    const usesCursor = cursorState === 'COPYING' || cursorState === 'VERIFYING'
      || cursorState === 'ROLLBACK_COPYING' || cursorState === 'ROLLBACK_VERIFYING';
    const phaseCursor = usesCursor
      ? Number.isSafeInteger(candidate.cursor) && candidate.cursor >= 0 && candidate.cursor < rebuilt.datasetIds.length
      : candidate.cursor === 0;
    const initial = candidate.state === 'REQUESTED' && candidate.cursor === 0 && candidate.version === 1
      && candidate.resumeState === null && candidate.updatedAt === candidate.createdAt;
    return phaseCursor && validVersion && validResume && isCanonicalTime(candidate.updatedAt)
      && candidate.updatedAt >= candidate.createdAt && (initial || candidate.state !== 'REQUESTED');
  } catch { return false; }
}

function conflict(): never { throw new TenantError('CONFLICT'); }
