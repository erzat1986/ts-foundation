import type { AccessGrant } from '../model/access-grant.js';
import { TenantError } from '../model/error.js';

export const MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES = 50_000;
const MAX_ID_LENGTH = 128;
const ID = /^[A-Za-z0-9._:-]+$/;

function isCanonicalId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && ID.test(value);
}

function isCanonicalTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export interface MoveGrantDeltaInput {
  readonly grants: readonly AccessGrant[];
  readonly movedTenantIds: readonly string[];
  readonly oldExternalAncestorIds: readonly string[];
  readonly newExternalAncestorIds: readonly string[];
  readonly now: number;
  readonly maxEntries?: number;
}

export interface MoveGrantDeltaEntry {
  readonly grantId: string;
  readonly subjectId: string;
  readonly resource: string;
  readonly action: string;
  readonly movedTarget: string;
}

export interface MoveGrantDelta {
  readonly added: readonly MoveGrantDeltaEntry[];
  readonly removed: readonly MoveGrantDeltaEntry[];
}

function uniqueIds(values: readonly string[]): Set<string> {
  if (!Array.isArray(values)) throw new TenantError('INVALID_INPUT');
  for (const value of values) if (!isCanonicalId(value)) throw new TenantError('INVALID_INPUT');
  const result = new Set(values);
  if (result.size !== values.length) throw new TenantError('INVALID_INPUT');
  return result;
}

function compareEntry(a: MoveGrantDeltaEntry, b: MoveGrantDeltaEntry): number {
  const left = [a.grantId, a.subjectId, a.resource, a.action, a.movedTarget];
  const right = [b.grantId, b.subjectId, b.resource, b.action, b.movedTarget];
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  }
  return 0;
}

/** 计算祖先子树迁移对显式后代grant的范围变化；精确grant与子树内部grant不受迁移影响。 */
export function calculateMoveGrantDelta(input: MoveGrantDeltaInput): MoveGrantDelta {
  if (!input || typeof input !== 'object' || !Array.isArray(input.grants) || !Array.isArray(input.movedTenantIds) ||
    !Array.isArray(input.oldExternalAncestorIds) || !Array.isArray(input.newExternalAncestorIds)) throw new TenantError('INVALID_INPUT');
  const maxEntries = input.maxEntries ?? MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES;
  if (!Number.isFinite(input.now) || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES) throw new TenantError('INVALID_INPUT');
  const moved = uniqueIds(input.movedTenantIds);
  const oldAncestors = uniqueIds(input.oldExternalAncestorIds);
  const newAncestors = uniqueIds(input.newExternalAncestorIds);
  const seenGrantIds = new Set<string>();
  const added: MoveGrantDeltaEntry[] = [];
  const removed: MoveGrantDeltaEntry[] = [];
  let entryCount = 0;

  for (const grant of input.grants) {
    if (!grant || typeof grant !== 'object' || !isCanonicalId(grant.id) || seenGrantIds.has(grant.id) || !isCanonicalId(grant.subjectId) ||
      !isCanonicalId(grant.targetTenantId) || typeof grant.resource !== 'string' || !grant.resource || grant.resource.trim() !== grant.resource ||
      !Array.isArray(grant.actions) || grant.actions.length === 0 || Array.from(grant.actions).some((action: unknown) => typeof action !== 'string' || !action) ||
      typeof grant.includeDescendants !== 'boolean' || !isCanonicalTime(grant.validFrom) || !isCanonicalTime(grant.expiresAt) ||
      !['ACTIVE','REVOKED'].includes(grant.state) || !Number.isSafeInteger(grant.version) || grant.version < 1) throw new TenantError('INVALID_INPUT');
    const validFrom = Date.parse(grant.validFrom);
    const expiresAt = Date.parse(grant.expiresAt);
    if (expiresAt <= validFrom) throw new TenantError('INVALID_INPUT');
    seenGrantIds.add(grant.id);
    if (grant.state !== 'ACTIVE' || !grant.includeDescendants || moved.has(grant.targetTenantId)) continue;
    if (new Set(grant.actions).size !== grant.actions.length) throw new TenantError('INVALID_INPUT');
    if (validFrom > input.now || input.now >= expiresAt) continue;
    const wasEffective = oldAncestors.has(grant.targetTenantId);
    const becomesEffective = newAncestors.has(grant.targetTenantId);
    if (wasEffective === becomesEffective) continue;
    const destination = becomesEffective ? added : removed;
    for (const action of grant.actions) {
      for (const movedTarget of moved) {
        entryCount += 1;
        if (entryCount > maxEntries) throw new TenantError('MOVE_LIMIT_EXCEEDED');
        destination.push({ grantId: grant.id, subjectId: grant.subjectId, resource: grant.resource, action, movedTarget });
      }
    }
  }

  added.sort(compareEntry);
  removed.sort(compareEntry);
  return { added, removed };
}
