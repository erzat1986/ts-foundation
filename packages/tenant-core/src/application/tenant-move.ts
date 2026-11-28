import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { SecurityChangeResult, TenantSecurityTarget } from '../model/security-change.js';
import type { TenantMoveImpactSnapshot } from '../model/tenant-move-impact.js';
import type { AuthorizationPort, Clock, GrantExpansionApprovalPolicy, SecurityChangeCoordinator, TransactionScope, UnitOfWork } from '../ports/index.js';
import { calculateMoveGrantDelta, MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES } from '../policies/move-grants.js';
import { calculateSubtreeMoveClosureDelta, MAX_TENANT_MOVE_CANDIDATE_EDGES, MAX_TENANT_MOVE_DEPTH, MAX_TENANT_MOVE_NODES } from '../policies/move-subtree.js';
import { calculateTenantMoveImpact, MAX_TENANT_MOVE_CONTEXT_CHANGES } from '../policies/move-impact.js';

export interface TenantMoveCommand { readonly sourceId: string; readonly newParentId: string; }
export interface TenantMovePlan {
  readonly sourceId: string; readonly sourceParentId: string; readonly sourceVersion: number;
  readonly newParentId: string; readonly targetVersion: number; readonly treeVersion: number;
  readonly evaluatedAt: string;
  readonly movedTenantIds: readonly string[];
  readonly grantVersions: readonly { readonly id: string; readonly version: number }[];
  readonly grantDelta: ReturnType<typeof calculateMoveGrantDelta>;
  readonly closureDelta: ReturnType<typeof calculateSubtreeMoveClosureDelta>;
  readonly impact: TenantMoveImpactSnapshot;
  readonly planHash: string;
}
export interface TenantMovePlanHasher { hash(canonicalPlan: string): Promise<string>; }
export type TenantMoveAuthorization = Pick<AuthorizationPort, 'checkManagement'>;
export interface TenantMoveResult {
  readonly sourceId: string;
  readonly newParentId: string;
  readonly sourceVersion: number;
  readonly treeVersion: number;
  readonly planHash: string;
}
export interface TenantMoveServiceOptions {
  readonly uow: UnitOfWork;
  readonly authorization: TenantMoveAuthorization;
  readonly hasher: TenantMovePlanHasher;
  readonly clock: Clock;
  readonly securityChanges: SecurityChangeCoordinator;
  readonly grantExpansionApproval: GrantExpansionApprovalPolicy;
  readonly nextId: () => string;
  readonly maxDepth?: number;
  readonly maxMovedTenants?: number;
  readonly maxGrantDeltaEntries?: number;
  readonly maxGrantVersionEntries?: number;
  readonly maxClosureCandidateEdges?: number;
}

export class TenantMoveService {
  private readonly maxDepth: number;
  private readonly maxMovedTenants: number;
  private readonly maxGrantDeltaEntries: number;
  private readonly maxGrantVersionEntries: number;
  private readonly maxClosureCandidateEdges: number;
  constructor(private readonly options: TenantMoveServiceOptions) {
    this.maxDepth = options.maxDepth ?? 64;
    this.maxMovedTenants = options.maxMovedTenants ?? MAX_TENANT_MOVE_NODES;
    this.maxGrantDeltaEntries = options.maxGrantDeltaEntries ?? MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES;
    this.maxGrantVersionEntries = options.maxGrantVersionEntries ?? MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES;
    this.maxClosureCandidateEdges = options.maxClosureCandidateEdges ?? MAX_TENANT_MOVE_CANDIDATE_EDGES;
    if (![this.maxDepth, this.maxMovedTenants, this.maxGrantDeltaEntries, this.maxGrantVersionEntries, this.maxClosureCandidateEdges].every(value => Number.isSafeInteger(value) && value > 0) ||
      this.maxDepth > MAX_TENANT_MOVE_DEPTH || this.maxMovedTenants > MAX_TENANT_MOVE_NODES || this.maxGrantDeltaEntries > MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES ||
      this.maxGrantVersionEntries > MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES || this.maxClosureCandidateEdges > MAX_TENANT_MOVE_CANDIDATE_EDGES) {
      throw new TenantError('INVALID_INPUT');
    }
  }

  async preview(actor: TenantContext, command: TenantMoveCommand): Promise<TenantMovePlan> {
    actor = snapshotActorContext(actor);
    if (!isTenantId(command?.sourceId) || !isTenantId(command.newParentId) || command.sourceId === command.newParentId) throw new TenantError('INVALID_INPUT');
    return this.options.uow.transaction(tx => this.createPlan(tx, actor, command));
  }

  /** Replays a persisted preview only after rechecking both original management scopes. */
  async authorizePreviewReplay(actor: TenantContext, plan: TenantMovePlan): Promise<void> {
    actor = snapshotActorContext(actor);
    const planSnapshot = snapshotTenantMovePlan(plan);
    if (!isValidTenantMovePlan(planSnapshot, this.maxMovedTenants, this.maxGrantDeltaEntries, this.maxGrantVersionEntries, this.maxClosureCandidateEdges)) {
      throw new TenantError('INVALID_INPUT');
    }
    await this.options.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actor);
      if (!await tx.tenants.get(planSnapshot.sourceParentId)) throw new TenantError('NOT_FOUND');
      await this.options.authorization.checkManagement(actor, planSnapshot.sourceParentId, 'tenant:manage-children');
      const currentSource = await tx.tenants.get(planSnapshot.sourceId);
      if (currentSource?.parentId === planSnapshot.newParentId && currentSource.version === planSnapshot.sourceVersion + 1) {
        if (!await tx.tenants.get(planSnapshot.newParentId)) throw new TenantError('NOT_FOUND');
        await this.options.authorization.checkManagement(actor, planSnapshot.newParentId, 'tenant:manage-children');
        return;
      }
      const current = await this.createPlan(tx, actor, { sourceId: planSnapshot.sourceId, newParentId: planSnapshot.newParentId }, planSnapshot.evaluatedAt);
      if (current.planHash !== planSnapshot.planHash) throw new TenantError('VERSION_CONFLICT');
    });
  }

  async execute(actor: TenantContext, plan: TenantMovePlan, confirmedPlanHash: string, requestId?: string): Promise<SecurityChangeResult<TenantMoveResult>> {
    actor = snapshotActorContext(actor);
    const planSnapshot = snapshotTenantMovePlan(plan);
    if (!isValidTenantMovePlan(planSnapshot, this.maxMovedTenants, this.maxGrantDeltaEntries, this.maxGrantVersionEntries, this.maxClosureCandidateEdges)) {
      throw new TenantError('INVALID_INPUT');
    }
    if (requestId !== undefined && (!isTenantId(requestId) || requestId.length > 200)) throw new TenantError('INVALID_INPUT');
    if (confirmedPlanHash !== planSnapshot.planHash || !/^[a-f0-9]{64}$/.test(confirmedPlanHash)) throw new TenantError('VERSION_CONFLICT');
    const { planHash, ...snapshot } = planSnapshot;
    const recalculatedHash = await this.options.hasher.hash(`tenant-move-plan:v2\n${canonicalPlan(snapshot)}`);
    if (recalculatedHash !== planHash) throw new TenantError('VERSION_CONFLICT');
    let checkedPlan: TenantMovePlan | undefined;
    const target = this.targetFor(planSnapshot);
    return this.options.securityChanges.run(actor, target,
      async (tx, persisted) => { checkedPlan = await this.authorizeCurrentPlan(tx, actor, persisted); },
      async (tx, persisted) => this.applyMove(tx, actor, persisted, checkedPlan, requestId));
  }

  async resume(actor: TenantContext, intentId: string, requestId?: string): Promise<SecurityChangeResult<TenantMoveResult>> {
    actor = snapshotActorContext(actor);
    if (requestId !== undefined && (!isTenantId(requestId) || requestId.length > 200)) throw new TenantError('INVALID_INPUT');
    let checkedPlan: TenantMovePlan | undefined;
    return this.options.securityChanges.resume<TenantSecurityTarget, TenantMoveResult>(actor, intentId, 'TENANT',
      async (tx, persisted) => { checkedPlan = await this.authorizeCurrentPlan(tx, actor, persisted); },
      async (tx, persisted) => this.applyMove(tx, actor, persisted, checkedPlan, requestId));
  }

  private async createPlan(tx: TransactionScope, actor: TenantContext, command: TenantMoveCommand, evaluatedAtInput?: string): Promise<TenantMovePlan> {
    await tx.tenants.lockTree();
    const source = await tx.tenants.get(command.sourceId);
    const target = await tx.tenants.get(command.newParentId);
    if (!source || !target) throw new TenantError('NOT_FOUND');
    if (!source.parentId) throw new TenantError('INVALID_TREE');
    if (source.localState !== 'ACTIVE' || target.localState !== 'ACTIVE' || source.provisioningState !== 'READY' || target.provisioningState !== 'READY') {
      throw new TenantError('INVALID_PARENT_STATE');
    }
    if (target.id === source.parentId) throw new TenantError('INVALID_INPUT');
    await this.options.authorization.checkManagement(actor, source.parentId, 'tenant:manage-children');
    await this.options.authorization.checkManagement(actor, target.id, 'tenant:manage-children');
    const oldAncestors = await tx.tenants.listAncestors(source.id, this.maxDepth);
    const targetAncestors = await tx.tenants.listAncestors(target.id, this.maxDepth);
    assertLineage(source.parentId, oldAncestors);
    assertLineage(target.parentId, targetAncestors);
    if ([...oldAncestors, ...targetAncestors].some(item => item.localState !== 'ACTIVE' || item.provisioningState !== 'READY')) {
      throw new TenantError('INVALID_PARENT_STATE');
    }
    const moved = await tx.tenants.getValidatedSubtree(source.id, this.maxDepth, this.maxMovedTenants);
    const movedRoot = moved.find(item => item.id === source.id);
    if (!movedRoot || movedRoot.parentId !== source.parentId) throw new TenantError('INVALID_TREE');
    const closureDelta = calculateSubtreeMoveClosureDelta({ sourceId: source.id, newParentId: target.id,
      oldParentAncestors: oldAncestors, newParentAncestors: [target, ...targetAncestors],
      subtree: moved, maxDepth: this.maxDepth, maxCandidateEdges: this.maxClosureCandidateEdges });
    const evaluatedAtMs = Date.parse(evaluatedAtInput ?? this.options.clock.now());
    if (!Number.isFinite(evaluatedAtMs)) throw new TenantError('INVALID_INPUT');
    const evaluatedAt = new Date(evaluatedAtMs).toISOString();
    const grants = await tx.businessGrants.listActiveDescendantGrants(
      [...new Set([...oldAncestors, target, ...targetAncestors].map(item => item.id))], evaluatedAt);
    if (evaluatedAtInput) {
      const currentGrants = await tx.businessGrants.listActiveDescendantGrants(
        [...new Set([...oldAncestors, target, ...targetAncestors].map(item => item.id))], this.options.clock.now());
      const currentVersions = currentGrants.map(grant => ({ id: grant.id, version: grant.version })).sort((a, b) => a.id.localeCompare(b.id));
      const plannedVersions = grants.map(grant => ({ id: grant.id, version: grant.version })).sort((a, b) => a.id.localeCompare(b.id));
      if (!sameGrantVersions(currentVersions, plannedVersions)) throw new TenantError('VERSION_CONFLICT');
    }
    const grantDelta = calculateMoveGrantDelta({ grants, movedTenantIds: moved.map(item => item.id),
      oldExternalAncestorIds: oldAncestors.map(item => item.id), newExternalAncestorIds: [target.id, ...targetAncestors.map(item => item.id)], now: Date.parse(evaluatedAt), maxEntries: this.maxGrantDeltaEntries });
    const impactData = await tx.tenantMoveImpacts.load({ sourceId: source.id, targetParentId: target.id, movedTenantIds: moved.map(item => item.id) });
    const impact = calculateTenantMoveImpact(moved.map(item => item.id), impactData);
    const treeVersion = await tx.tenants.getTreeVersion();
    const grantVersions = grants.map(grant => ({ id: grant.id, version: grant.version })).sort((a, b) => a.id.localeCompare(b.id));
    const snapshot = { sourceId: source.id, sourceParentId: source.parentId, sourceVersion: source.version,
      newParentId: target.id, targetVersion: target.version, treeVersion, evaluatedAt, movedTenantIds: moved.map(item => item.id).sort(),
      grantVersions, grantDelta, closureDelta, impact };
    const planHash = await this.options.hasher.hash(`tenant-move-plan:v2\n${canonicalPlan(snapshot)}`);
    if (!/^[a-f0-9]{64}$/.test(planHash)) throw new TenantError('INVALID_INPUT');
    return { ...snapshot, planHash };
  }

  private async authorizeCurrentPlan(tx: TransactionScope, actor: TenantContext, target: TenantSecurityTarget): Promise<TenantMovePlan | undefined> {
    const command = target.moveCommand;
    if (!command) throw new TenantError('INVALID_INPUT');
    if (target.intentState === 'COMPLETE') {
      await this.options.authorization.checkManagement(actor, command.sourceParentId, 'tenant:manage-children');
      await this.options.authorization.checkManagement(actor, command.newParentId, 'tenant:manage-children');
      return undefined;
    }
    const current = await this.createPlan(tx, actor, { sourceId: target.targetId, newParentId: command.newParentId }, command.evaluatedAt);
    const unchanged = current.sourceParentId === command.sourceParentId && current.sourceVersion === target.expectedVersion &&
      current.newParentId === command.newParentId && current.targetVersion === command.targetVersion && current.treeVersion === command.treeVersion &&
      current.planHash === command.planHash && sameGrantVersions(current.grantVersions, command.grantVersions) &&
      sameDelta(current.grantDelta.added, command.addedDelta) && sameDelta(current.grantDelta.removed, command.removedDelta);
    if (!unchanged) throw new TenantError('VERSION_CONFLICT');
    return current;
  }

  private async applyMove(tx: TransactionScope, actor: TenantContext, target: TenantSecurityTarget, plan: TenantMovePlan | undefined,
    requestId?: string): Promise<TenantMoveResult> {
    if (!plan || !target.moveCommand || plan.planHash !== target.moveCommand.planHash) throw new TenantError('VERSION_CONFLICT');
    if (plan.grantDelta.added.length > 0) {
      // 这里只作授权决策；外部人工审批须在execute前持久化，policy本身不能执行不可回滚副作用。
      await this.options.grantExpansionApproval.assertGrantExpansionPreapproved(actor, { planHash: plan.planHash, added: plan.grantDelta.added });
    }
    const treeVersion = await tx.tenants.moveSubtree(plan.sourceId, plan.sourceParentId, plan.newParentId,
      plan.sourceVersion, plan.targetVersion, plan.treeVersion, plan.movedTenantIds, plan.grantVersions, plan.evaluatedAt, plan.closureDelta);
    const eventId = this.options.nextId();
    const occurredAt = this.options.clock.now();
    const sourceVersion = plan.sourceVersion + 1;
    await tx.appendAudit({ eventId, aggregateId: plan.sourceId, aggregateVersion: sourceVersion, actorId: actor.subjectId,
      action: 'tenant.subtree-move', requestId: requestId ?? eventId, occurredAt });
    await tx.appendOutbox({ eventId, aggregateId: plan.sourceId, aggregateVersion: sourceVersion, type: 'tenant.subtree-moved',
      payload: { sourceId: plan.sourceId, oldParentId: plan.sourceParentId, newParentId: plan.newParentId,
        addedGrantScope: plan.grantDelta.added.map(entry => ({ grantId: entry.grantId, subjectId: entry.subjectId, resource: entry.resource, action: entry.action, movedTarget: entry.movedTarget })),
        removedGrantScope: plan.grantDelta.removed.map(entry => ({ grantId: entry.grantId, subjectId: entry.subjectId, resource: entry.resource, action: entry.action, movedTarget: entry.movedTarget })) }, occurredAt });
    return { sourceId: plan.sourceId, newParentId: plan.newParentId, sourceVersion, treeVersion, planHash: plan.planHash };
  }

  private targetFor(plan: TenantMovePlan): TenantSecurityTarget {
    return { kind: 'TENANT', targetId: plan.sourceId, expectedVersion: plan.sourceVersion,
      moveCommand: { sourceParentId: plan.sourceParentId, sourceVersion: plan.sourceVersion, newParentId: plan.newParentId, planHash: plan.planHash,
        targetVersion: plan.targetVersion, treeVersion: plan.treeVersion, evaluatedAt: plan.evaluatedAt, grantVersions: plan.grantVersions,
        addedDelta: plan.grantDelta.added, removedDelta: plan.grantDelta.removed } };
  }
}

function assertLineage(parentId: string | null, ancestors: readonly { readonly id: string; readonly parentId: string | null }[]): void {
  if ((ancestors[0]?.id ?? null) !== parentId || ancestors.some((item, index) => item.parentId !== (ancestors[index + 1]?.id ?? null))) {
    throw new TenantError('INVALID_TREE');
  }
}

function sameGrantVersions(left: readonly { readonly id: string; readonly version: number }[], right: readonly { readonly id: string; readonly version: number }[]): boolean {
  return left.length === right.length && left.every((grant, index) => grant.id === right[index]?.id && grant.version === right[index]?.version);
}

function sameDelta(left: readonly { readonly grantId: string; readonly subjectId: string; readonly resource: string; readonly action: string; readonly movedTarget: string }[],
  right: readonly { readonly grantId: string; readonly subjectId: string; readonly resource: string; readonly action: string; readonly movedTarget: string }[]): boolean {
  return left.length === right.length && left.every((entry, index) => {
    const other = right[index];
    return entry.grantId === other?.grantId && entry.subjectId === other.subjectId && entry.resource === other.resource &&
      entry.action === other.action && entry.movedTarget === other.movedTarget;
  });
}

type TenantMovePlanSnapshot = Omit<TenantMovePlan, 'planHash'>;

function isTenantId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function snapshotTenantMovePlan(value: unknown): unknown {
  try {
    const clone = (globalThis as typeof globalThis & { structuredClone?: (input: unknown) => unknown }).structuredClone;
    return clone ? clone(value) : null;
  }
  catch { return null; }
}

function isValidTenantMovePlan(value: unknown, maxMoved: number, maxGrantDelta: number, maxGrantVersions: number, maxClosureEdges: number): value is TenantMovePlan {
  if (!value || typeof value !== 'object') return false;
  const plan = value as Partial<TenantMovePlan>;
  const isId = (item: unknown): item is string => typeof item === 'string' && item.length > 0 && item.trim() === item;
  const isVersion = (item: unknown): item is number => Number.isSafeInteger(item) && (item as number) > 0;
  const isUniqueIdArray = (items: unknown, max: number): items is readonly string[] => Array.isArray(items) && items.length <= max &&
    items.every(isId) && new Set(items).size === items.length;
  const isGrantVersions = (items: unknown): items is TenantMovePlan['grantVersions'] => Array.isArray(items) && items.length <= maxGrantVersions &&
    items.every(item => !!item && typeof item === 'object' && isId(item.id) && isVersion(item.version)) &&
    new Set(items.map(item => item.id)).size === items.length;
  const isGrantDelta = (items: unknown): items is TenantMovePlan['grantDelta']['added'] => Array.isArray(items) && items.length <= maxGrantDelta &&
    items.every(item => !!item && typeof item === 'object' && isId(item.grantId) && isId(item.subjectId) && isId(item.resource) &&
      isId(item.action) && isId(item.movedTarget));
  const isClosureEdges = (items: unknown): items is TenantMovePlan['closureDelta']['add'] => Array.isArray(items) && items.length <= maxClosureEdges &&
    items.every(item => !!item && typeof item === 'object' && isId(item.ancestorId) && isId(item.descendantId) &&
      Number.isSafeInteger(item.depth) && item.depth >= 0);
  const isConfigSource = (item: unknown): boolean => {
    if (!item || typeof item !== 'object') return false;
    const source = item as Record<string, unknown>;
    if (!['NONE', 'PLATFORM', 'TENANT'].includes(String(source.scope)) || typeof source.secretConfigured !== 'boolean') return false;
    if (source.scope === 'NONE') return source.tenantId === null && source.nodeId === null && source.version === null && !source.secretConfigured;
    return (source.scope === 'PLATFORM' ? source.tenantId === null : isId(source.tenantId)) && isId(source.nodeId) && isVersion(source.version);
  };
  const impact = plan.impact as TenantMoveImpactSnapshot | undefined;
  const isImpact = !!impact && Array.isArray(impact.configurationChanges) && impact.configurationChanges.length <= MAX_TENANT_MOVE_CONTEXT_CHANGES &&
    impact.configurationChanges.every(change => !!change && typeof change === 'object' && isId(change.tenantId) && isId(change.namespace) && isId(change.key) &&
      isConfigSource(change.before) && isConfigSource(change.after) && JSON.stringify(change.before) !== JSON.stringify(change.after)) &&
    Array.isArray(impact.administratorChanges) && impact.administratorChanges.length <= MAX_TENANT_MOVE_CONTEXT_CHANGES &&
    impact.administratorChanges.every(change => !!change && typeof change === 'object' && isId(change.grantId) && isId(change.subjectId) && isId(change.scopeTenantId) &&
      isVersion(change.version) && Array.isArray(change.actions) && change.actions.length > 0 && change.actions.every(isId) &&
      ['EXPANDS', 'CONTRACTS'].includes(change.direction) && isVersion(change.affectedTenantCount));
  const delta = plan.grantDelta as TenantMovePlan['grantDelta'] | undefined;
  const closure = plan.closureDelta as TenantMovePlan['closureDelta'] | undefined;
  return isId(plan.sourceId) && isId(plan.sourceParentId) && isVersion(plan.sourceVersion) && isId(plan.newParentId) && isVersion(plan.targetVersion) &&
    isVersion(plan.treeVersion) && typeof plan.evaluatedAt === 'string' && Number.isFinite(Date.parse(plan.evaluatedAt)) &&
    new Date(Date.parse(plan.evaluatedAt)).toISOString() === plan.evaluatedAt && isUniqueIdArray(plan.movedTenantIds, maxMoved) &&
    isGrantVersions(plan.grantVersions) && !!delta &&
    Array.isArray(delta.added) && Array.isArray(delta.removed) && delta.added.length + delta.removed.length <= maxGrantDelta &&
    isGrantDelta(delta.added) && isGrantDelta(delta.removed) && !!closure && isClosureEdges(closure.add) && isClosureEdges(closure.remove) && isImpact &&
    typeof plan.planHash === 'string' && /^[a-f0-9]{64}$/.test(plan.planHash);
}

function canonicalPlan(plan: TenantMovePlanSnapshot): string {
  const grantEntries = (entries: TenantMovePlan['grantDelta']['added']) => entries
    .map(entry => ({ grantId: entry.grantId, subjectId: entry.subjectId, resource: entry.resource, action: entry.action, movedTarget: entry.movedTarget }))
    .sort((left, right) => left.grantId.localeCompare(right.grantId) || left.movedTarget.localeCompare(right.movedTarget) ||
      left.subjectId.localeCompare(right.subjectId) || left.resource.localeCompare(right.resource) || left.action.localeCompare(right.action));
  const closureEdges = (edges: TenantMovePlan['closureDelta']['add']) => edges
    .map(edge => ({ ancestorId: edge.ancestorId, descendantId: edge.descendantId, depth: edge.depth }))
    .sort((left, right) => left.ancestorId.localeCompare(right.ancestorId) || left.descendantId.localeCompare(right.descendantId) || left.depth - right.depth);
  const configSource = (source: TenantMoveImpactSnapshot['configurationChanges'][number]['before']) => ({
    scope: source.scope, tenantId: source.tenantId, nodeId: source.nodeId, version: source.version, secretConfigured: source.secretConfigured,
  });
  const impact = {
    configurationChanges: [...plan.impact.configurationChanges].map(change => ({ tenantId: change.tenantId, namespace: change.namespace, key: change.key,
      before: configSource(change.before), after: configSource(change.after) }))
      .sort((left, right) => left.tenantId.localeCompare(right.tenantId) || left.namespace.localeCompare(right.namespace) || left.key.localeCompare(right.key)),
    administratorChanges: [...plan.impact.administratorChanges].map(change => ({ grantId: change.grantId, subjectId: change.subjectId,
      scopeTenantId: change.scopeTenantId, actions: [...change.actions].sort(), version: change.version,
      direction: change.direction, affectedTenantCount: change.affectedTenantCount }))
      .sort((left, right) => left.grantId.localeCompare(right.grantId)),
  };
  return JSON.stringify({
    sourceId: plan.sourceId, sourceParentId: plan.sourceParentId, sourceVersion: plan.sourceVersion,
    newParentId: plan.newParentId, targetVersion: plan.targetVersion, treeVersion: plan.treeVersion,
    evaluatedAt: plan.evaluatedAt,
    movedTenantIds: [...plan.movedTenantIds].sort(),
    grantVersions: [...plan.grantVersions].sort((left, right) => left.id.localeCompare(right.id)),
    grantDelta: { added: grantEntries(plan.grantDelta.added), removed: grantEntries(plan.grantDelta.removed) },
    closureDelta: { remove: closureEdges(plan.closureDelta.remove), add: closureEdges(plan.closureDelta.add) },
    impact,
  });
}
