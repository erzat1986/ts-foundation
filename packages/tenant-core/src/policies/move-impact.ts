import { TenantError } from '../model/error.js';
import type { TenantMoveConfigCandidate, TenantMoveConfigSourceSnapshot, TenantMoveImpactData, TenantMoveImpactSnapshot } from '../model/tenant-move-impact.js';

export const MAX_TENANT_MOVE_CONTEXT_CHANGES = 50_000;
const NONE: TenantMoveConfigSourceSnapshot = Object.freeze({ scope: 'NONE', tenantId: null, nodeId: null, version: null, secretConfigured: false });

/** Calculate the effective-source and SUBTREE administrator deltas without exposing config values. */
export function calculateTenantMoveImpact(movedTenantIds: readonly string[], data: TenantMoveImpactData): TenantMoveImpactSnapshot {
  if (!Array.isArray(movedTenantIds) || movedTenantIds.length === 0 || movedTenantIds.length > 10_000 ||
      Array.from(movedTenantIds).some(id => !validText(id)) || new Set(movedTenantIds).size !== movedTenantIds.length || !data ||
      !Array.isArray(data.internalAncestors) || !Array.isArray(data.oldExternalAncestors) || !Array.isArray(data.newExternalAncestors) ||
      !Array.isArray(data.configCandidates) || !Array.isArray(data.administrators)) throw new TenantError('INVALID_TREE');

  const moved = new Set(movedTenantIds);
  for (const ancestors of [data.oldExternalAncestors, data.newExternalAncestors]) {
    if (Array.from(ancestors).some(id => !validText(id) || moved.has(id)) || new Set(ancestors).size !== ancestors.length) {
      throw new TenantError('INVALID_TREE');
    }
  }
  const internal = new Map<string, string[]>();
  const internalRows = new Map<string, { readonly tenantId: string; readonly ancestorTenantId: string; readonly depth: number }[]>();
  for (const row of data.internalAncestors) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !validText(row.tenantId) || !validText(row.ancestorTenantId) ||
        !moved.has(row.tenantId) || !moved.has(row.ancestorTenantId) || !Number.isSafeInteger(row.depth) || row.depth < 0) throw new TenantError('INVALID_TREE');
    const ancestors = internal.get(row.tenantId) ?? [];
    if (ancestors.includes(row.ancestorTenantId)) throw new TenantError('INVALID_TREE');
    ancestors.push(row.ancestorTenantId);
    internal.set(row.tenantId, ancestors);
    const rows = internalRows.get(row.tenantId) ?? [];
    rows.push(row);
    internalRows.set(row.tenantId, rows);
  }
  for (const tenantId of moved) if (!internal.has(tenantId)) throw new TenantError('INVALID_TREE');
  for (const [tenantId, rows] of internalRows) {
    rows.sort((left, right) => left.depth - right.depth);
    if (rows.length !== internal.get(tenantId)?.length || rows[0]?.ancestorTenantId !== tenantId || rows.some((row, index) => row.depth !== index)) {
      throw new TenantError('INVALID_TREE');
    }
    internal.set(tenantId, rows.map(row => row.ancestorTenantId));
  }
  for (const ancestors of internal.values()) {
    for (let depth = 1; depth < ancestors.length; depth++) {
      const ancestorChain = internal.get(ancestors[depth]!);
      if (!ancestorChain || ancestorChain.length !== ancestors.length - depth ||
          ancestorChain.some((ancestorId, index) => ancestorId !== ancestors[depth + index])) throw new TenantError('INVALID_TREE');
    }
  }
  const roots = [...internal].filter(([, ancestors]) => ancestors.length === 1).map(([tenantId]) => tenantId);
  const root = roots[0];
  if (roots.length !== 1 || !root || [...internal.values()].some(ancestors => !ancestors.includes(root))) {
    throw new TenantError('INVALID_TREE');
  }

  const candidatesByScope = new Map<string, Map<string, TenantMoveConfigCandidate>>();
  const externalScopes = new Set([...data.oldExternalAncestors, ...data.newExternalAncestors]);
  const keys = new Set<string>();
  for (const candidate of data.configCandidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) ||
        (candidate.tenantId !== null && (!validText(candidate.tenantId) || !moved.has(candidate.tenantId) && !externalScopes.has(candidate.tenantId))) ||
        !validText(candidate.nodeId) || !validText(candidate.namespace) || !validText(candidate.key) || !Number.isSafeInteger(candidate.version) || candidate.version < 1 ||
        typeof candidate.secretConfigured !== 'boolean') throw new TenantError('INVALID_TREE');
    const scope = configScopeKey(candidate.tenantId);
    const byKey = candidatesByScope.get(scope) ?? new Map<string, TenantMoveConfigCandidate>();
    const key = JSON.stringify([candidate.namespace, candidate.key]);
    if (byKey.has(key)) throw new TenantError('INVALID_TREE');
    byKey.set(key, candidate);
    candidatesByScope.set(scope, byKey);
    if (candidate.tenantId === null || externalScopes.has(candidate.tenantId)) keys.add(key);
  }

  // Bound CPU work before expanding every moved tenant across inherited keys.
  if (moved.size * keys.size > MAX_TENANT_MOVE_CONTEXT_CHANGES * 10) throw new TenantError('MOVE_LIMIT_EXCEEDED');
  const configurationChanges: TenantMoveImpactSnapshot['configurationChanges'][number][] = [];
  for (const tenantId of [...moved].sort()) {
    const internalScopes = internal.get(tenantId)!;
    for (const key of keys) {
      if (internalScopes.some(scope => candidatesByScope.get(configScopeKey(scope))?.has(key))) continue;
      const before = resolveSource(data.oldExternalAncestors, candidatesByScope, key);
      const after = resolveSource(data.newExternalAncestors, candidatesByScope, key);
      if (sameSource(before, after)) continue;
      const [namespace, configKey] = JSON.parse(key) as [string, string];
      configurationChanges.push({ tenantId, namespace, key: configKey, before, after });
      if (configurationChanges.length > MAX_TENANT_MOVE_CONTEXT_CHANGES) throw new TenantError('MOVE_LIMIT_EXCEEDED');
    }
  }

  const oldScopes = new Set(data.oldExternalAncestors);
  const newScopes = new Set(data.newExternalAncestors);
  const administratorChanges: TenantMoveImpactSnapshot['administratorChanges'][number][] = [];
  const seenAdmins = new Set<string>();
  for (const grant of data.administrators) {
    if (!grant || typeof grant !== 'object' || Array.isArray(grant) ||
        !validText(grant.grantId) || !validText(grant.subjectId) || !validText(grant.scopeTenantId) || !Number.isSafeInteger(grant.version) || grant.version < 1 ||
        !Array.isArray(grant.actions) || grant.actions.length === 0 || grant.actions.some((action: string) => !validText(action)) || seenAdmins.has(grant.grantId)) throw new TenantError('INVALID_TREE');
    seenAdmins.add(grant.grantId);
    const wasInScope = oldScopes.has(grant.scopeTenantId);
    const isInScope = newScopes.has(grant.scopeTenantId);
    if (wasInScope === isInScope) continue;
    administratorChanges.push({ grantId: grant.grantId, subjectId: grant.subjectId, scopeTenantId: grant.scopeTenantId,
      actions: [...grant.actions].sort(), version: grant.version, direction: isInScope ? 'EXPANDS' : 'CONTRACTS', affectedTenantCount: moved.size });
    if (administratorChanges.length > MAX_TENANT_MOVE_CONTEXT_CHANGES) throw new TenantError('MOVE_LIMIT_EXCEEDED');
  }
  administratorChanges.sort((left, right) => left.grantId.localeCompare(right.grantId));
  return Object.freeze({ configurationChanges: Object.freeze(configurationChanges), administratorChanges: Object.freeze(administratorChanges) });
}

function resolveSource(lineage: readonly string[], candidates: ReadonlyMap<string, Map<string, TenantMoveConfigCandidate>>,
  key: string): TenantMoveConfigSourceSnapshot {
  for (const tenantId of lineage) {
    const candidate = candidates.get(configScopeKey(tenantId))?.get(key);
    if (candidate) return snapshot(candidate, 'TENANT');
  }
  const platform = candidates.get(configScopeKey(null))?.get(key);
  return platform ? snapshot(platform, 'PLATFORM') : NONE;
}

function configScopeKey(tenantId: string | null): string { return tenantId === null ? 'P:' : `T:${tenantId}`; }
function validText(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.trim() === value; }

function snapshot(candidate: TenantMoveConfigCandidate, scope: 'PLATFORM' | 'TENANT'): TenantMoveConfigSourceSnapshot {
  return { scope, tenantId: candidate.tenantId, nodeId: candidate.nodeId, version: candidate.version, secretConfigured: candidate.secretConfigured };
}

function sameSource(left: TenantMoveConfigSourceSnapshot, right: TenantMoveConfigSourceSnapshot): boolean {
  return left.scope === right.scope && left.tenantId === right.tenantId && left.nodeId === right.nodeId &&
    left.version === right.version && left.secretConfigured === right.secretConfigured;
}
