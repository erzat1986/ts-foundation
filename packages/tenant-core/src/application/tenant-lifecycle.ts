import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { PurgeConfirmation, TenantLifecycleRecord, TenantPurgeWorkflow, TenantPurgeModuleHook } from '../model/tenant-lifecycle.js';
import type { Tenant } from '../model/tenant.js';
import type { Clock } from '../ports/index.js';
import type {
  TenantArchiveRetentionPolicy, TenantLifecycleTransactionScope, TenantLifecycleUnitOfWork, TenantPurgeStarter,
} from '../ports/tenant-lifecycle.js';

const DEFAULT_CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const AUDIT_AGGREGATE = (tenantId: string): string => `tenant:${tenantId}`;

export interface TenantLifecycleServiceOptions {
  readonly uow: TenantLifecycleUnitOfWork;
  readonly retention: TenantArchiveRetentionPolicy;
  readonly purgeStarter: TenantPurgeStarter;
  readonly clock: Clock;
  readonly nextId: () => string;
  readonly confirmationTtlMs?: number;
  readonly moduleHooks?: readonly TenantPurgeModuleHook[];
}

export interface PurgeConfirmationView {
  readonly confirmationId: string;
  readonly tenantId: string;
  readonly expectedTenantVersion: number;
  readonly purgeEligibleAt: string;
  readonly expiresAt: string;
}

export interface PurgeRequestView {
  readonly workflowId: string;
  readonly status: 'STARTED' | 'PENDING' | 'REPLAYED';
  readonly state: 'PENDING' | 'RUNNING' | 'BLOCKED_AUTH' | 'CONFLICT' | 'UNKNOWN' | 'FAILED' | 'COMPLETED';
  readonly version: number;
  readonly requestId?: string;
}
export interface ConfirmPurgeOptions {
  readonly tenantId: string;
  readonly expectedTenantVersion: number;
  readonly requestId?: string;
  readonly idempotency?: TenantLifecycleIdempotencyInput;
}
export interface TenantLifecycleIdempotencyInput { readonly key: string; readonly inputHash: string; }

/** Core生命周期用例；具体权限、保留策略与PG屏障由宿主适配。 */
export class TenantLifecycleService {
  private readonly confirmationTtlMs: number;
  private readonly moduleHooks: readonly TenantPurgeModuleHook[];

  constructor(private readonly options: TenantLifecycleServiceOptions) {
    this.confirmationTtlMs = options.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS;
    if (!Number.isSafeInteger(this.confirmationTtlMs) || this.confirmationTtlMs < 1 || this.confirmationTtlMs > 60 * 60 * 1000) {
      throw new TenantError('INVALID_INPUT');
    }
    this.moduleHooks = Object.freeze([...(options.moduleHooks ?? [])].map(hook => {
      if (!hook || !isIdentifier(hook.id) || hook.id.length > 140 || !isIdentifier(hook.providerId)) throw new TenantError('INVALID_INPUT');
      return Object.freeze({ id: hook.id, providerId: hook.providerId });
    }));
    if (new Set(this.moduleHooks.map(hook => hook.id)).size !== this.moduleHooks.length) throw new TenantError('INVALID_INPUT');
  }

  deactivate(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string,
    idempotency?: TenantLifecycleIdempotencyInput): Promise<Tenant> {
    actor = snapshotActorContext(actor);
    return this.setLocalState(actor, tenantId, expectedVersion, 'ACTIVE', 'INACTIVE', 'tenant:deactivate', 'deactivate', 'tenant.deactivated', requestId, idempotency);
  }

  activate(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string,
    idempotency?: TenantLifecycleIdempotencyInput): Promise<Tenant> {
    actor = snapshotActorContext(actor);
    return this.setLocalState(actor, tenantId, expectedVersion, 'INACTIVE', 'ACTIVE', 'tenant:activate', 'activate', 'tenant.activated', requestId, idempotency);
  }

  private async setLocalState(actor: TenantContext, tenantId: string, expectedVersion: number,
    fromState: 'ACTIVE' | 'INACTIVE', toState: 'ACTIVE' | 'INACTIVE', action: 'tenant:activate' | 'tenant:deactivate',
    operation: 'activate' | 'deactivate', eventType: 'tenant.activated' | 'tenant.deactivated', requestId?: string,
    idempotency?: TenantLifecycleIdempotencyInput): Promise<Tenant> {
    assertCommand(actor, tenantId, expectedVersion);
    if (requestId !== undefined && !isIdentifier(requestId)) throw new TenantError('INVALID_INPUT');
    if (idempotency !== undefined && (!isIdentifier(idempotency.key) || !/^[a-f0-9]{64}$/.test(idempotency.inputHash))) {
      throw new TenantError('INVALID_INPUT');
    }
    return this.options.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.management.checkManagement(actor, tenantId, action);
      const claim = await claimLifecycleIdempotency(tx, actor, operation, idempotency);
      if (claim?.status === 'REPLAY') return parseTenantSnapshot(claim.resultRef, tenantId);
      const tenant = await requireTenant(tx, tenantId, expectedVersion);
      await tx.lifecycle.assertStateChangeAllowed(tenantId);
      if (tenant.localState !== fromState || tenant.provisioningState !== 'READY') throw new TenantError('INVALID_PARENT_STATE');
      const updated: Tenant = { ...tenant, localState: toState, version: expectedVersion + 1 };
      await tx.tenants.updateVersioned(updated, expectedVersion);
      await tx.tenants.incrementTreeVersion();
      await emit(tx, this.options.nextId, actor, updated, eventType, canonicalNow(this.options.clock), undefined, requestId);
      await completeLifecycleIdempotency(tx, claim, updated);
      return updated;
    });
  }

  async archive(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string,
    idempotency?: TenantLifecycleIdempotencyInput): Promise<Tenant> {
    actor = snapshotActorContext(actor);
    assertCommand(actor, tenantId, expectedVersion);
    assertLifecycleRequest(requestId, idempotency);
    return this.options.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.management.checkManagement(actor, tenantId, 'tenant:archive');
      const claim = await claimLifecycleIdempotency(tx, actor, 'archive', idempotency);
      if (claim?.status === 'REPLAY') return parseTenantSnapshot(claim.resultRef, tenantId);
      const tenant = await requireTenant(tx, tenantId, expectedVersion);
      await tx.lifecycle.assertStateChangeAllowed(tenantId);
      if (tenant.localState !== 'INACTIVE' || tenant.provisioningState !== 'READY') throw new TenantError('INVALID_PARENT_STATE');
      if ((await tx.tenants.listTreePage(tenantId, 'children', false, null, 1)).length > 0) throw new TenantError('CONFLICT');
      if (await tx.lifecycle.getRecord(tenantId)) throw new TenantError('CONFLICT');

      const retentionMs = await this.options.retention.getRetentionMs(actor, tenantId);
      if (retentionMs === null || !Number.isSafeInteger(retentionMs) || retentionMs < 0 || retentionMs > 20 * 365 * 24 * 60 * 60 * 1000) {
        throw new TenantError('INVALID_INPUT');
      }
      const archivedAt = this.options.clock.now();
      const archivedMs = Date.parse(archivedAt);
      if (!Number.isFinite(archivedMs) || !Number.isFinite(archivedMs + retentionMs)) throw new TenantError('INVALID_INPUT');
      const purgeEligibleAt = new Date(archivedMs + retentionMs).toISOString();
      const updated: Tenant = { ...tenant, localState: 'ARCHIVED', version: expectedVersion + 1 };
      const record: TenantLifecycleRecord = {
        tenantId, archivedAt, purgeEligibleAt, archivedBy: actor.subjectId, version: updated.version,
      };
      await tx.tenants.updateVersioned(updated, expectedVersion);
      await tx.lifecycle.saveArchiveRecord(record, expectedVersion);
      await tx.tenants.incrementTreeVersion();
      await emit(tx, this.options.nextId, actor, updated, 'tenant.archived', archivedAt, undefined, requestId);
      await completeLifecycleIdempotency(tx, claim, updated);
      return updated;
    });
  }

  async restore(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string,
    idempotency?: TenantLifecycleIdempotencyInput): Promise<Tenant> {
    actor = snapshotActorContext(actor);
    assertCommand(actor, tenantId, expectedVersion);
    assertLifecycleRequest(requestId, idempotency);
    return this.options.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.management.checkManagement(actor, tenantId, 'tenant:restore');
      const claim = await claimLifecycleIdempotency(tx, actor, 'restore', idempotency);
      if (claim?.status === 'REPLAY') return parseTenantSnapshot(claim.resultRef, tenantId);
      const tenant = await requireTenant(tx, tenantId, expectedVersion);
      await tx.lifecycle.assertStateChangeAllowed(tenantId);
      if (tenant.localState !== 'ARCHIVED' || tenant.provisioningState !== 'READY') throw new TenantError('INVALID_PARENT_STATE');
      const record = await tx.lifecycle.getRecord(tenantId);
      if (!record || record.version !== tenant.version) throw new TenantError('CONFLICT');
      await tx.lifecycle.assertRestoreReady(tenantId, tenant.version);
      const updated: Tenant = { ...tenant, localState: 'INACTIVE', version: expectedVersion + 1 };
      await tx.tenants.updateVersioned(updated, expectedVersion);
      await tx.lifecycle.clearArchiveRecord(tenantId, expectedVersion);
      await tx.tenants.incrementTreeVersion();
      await emit(tx, this.options.nextId, actor, updated, 'tenant.restored', canonicalNow(this.options.clock), undefined, requestId);
      await completeLifecycleIdempotency(tx, claim, updated);
      return updated;
    });
  }

  async preparePurge(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string,
    idempotency?: TenantLifecycleIdempotencyInput): Promise<PurgeConfirmationView> {
    actor = snapshotActorContext(actor);
    assertCommand(actor, tenantId, expectedVersion);
    assertLifecycleRequest(requestId, idempotency);
    return this.options.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.management.checkManagement(actor, tenantId, 'tenant:purge');
      const claim = await claimLifecycleIdempotency(tx, actor, 'preparePurge', idempotency);
      if (claim?.status === 'REPLAY') return parsePurgeConfirmationSnapshot(claim.resultRef, tenantId);
      const tenant = await requireTenant(tx, tenantId, expectedVersion);
      assertPurgeEligible(tenant);
      const record = await tx.lifecycle.getRecord(tenantId);
      const now = Date.parse(this.options.clock.now());
      if (!record || record.version !== tenant.version || !record.purgeEligibleAt || !Number.isFinite(now) || Date.parse(record.purgeEligibleAt) > now) {
        throw new TenantError('CONFLICT');
      }
      if ((await tx.tenants.listTreePage(tenantId, 'children', false, null, 1)).length > 0) throw new TenantError('CONFLICT');
      const id = this.options.nextId();
      if (!Number.isFinite(now) || !Number.isFinite(now + this.confirmationTtlMs)) throw new TenantError('INVALID_INPUT');
      const expiresAt = new Date(now + this.confirmationTtlMs).toISOString();
      const confirmation: PurgeConfirmation = {
        id, tenantId, actorSubjectId: actor.subjectId, actorSessionRef: actor.sessionRef,
        expectedTenantVersion: tenant.version, expiresAt, consumedWorkflowId: null,
      };
      await tx.lifecycle.createConfirmation(confirmation);
      const result = { confirmationId: id, tenantId, expectedTenantVersion: tenant.version,
        purgeEligibleAt: record.purgeEligibleAt!, expiresAt };
      await completeLifecycleIdempotency(tx, claim, result);
      return result;
    });
  }

  async confirmPurge(actor: TenantContext, confirmationId: string, options: ConfirmPurgeOptions): Promise<PurgeRequestView> {
    actor = snapshotActorContext(actor);
    assertActor(actor);
    if (!isIdentifier(confirmationId)) throw new TenantError('INVALID_INPUT');
    if (!options) throw new TenantError('INVALID_INPUT');
    assertCommand(actor, options.tenantId, options.expectedTenantVersion);
    assertLifecycleRequest(options.requestId, options.idempotency);
    const request = await this.options.uow.transaction(async tx => {
      const confirmation = await tx.lifecycle.getConfirmation(confirmationId);
      if (!confirmation) throw new TenantError('NOT_FOUND');
      if (confirmation.actorSubjectId !== actor.subjectId || confirmation.actorSessionRef !== actor.sessionRef) throw new TenantError('FORBIDDEN');
      if (confirmation.tenantId !== options.tenantId) throw new TenantError('INVALID_INPUT');
      await tx.tenants.lockTree();
      await tx.management.checkManagement(actor, confirmation.tenantId, 'tenant:purge');
      const claim = await claimLifecycleIdempotency(tx, actor, 'confirmPurge', options.idempotency);
      if (claim?.status === 'REPLAY') {
        const snapshot = parsePurgeRequestSnapshot(claim.resultRef);
        const replay = await readCurrentPurgeRequest(tx, snapshot.workflowId, 'REPLAYED', snapshot.requestId,
          confirmation.tenantId, confirmation.expectedTenantVersion);
        return { ...replay, tenantId: confirmation.tenantId, expectedTenantVersion: confirmation.expectedTenantVersion };
      }
      if (confirmation.expectedTenantVersion !== options.expectedTenantVersion) {
        throw new TenantError('VERSION_CONFLICT');
      }
      const now = Date.parse(this.options.clock.now());
      if (!Number.isFinite(now)) throw new TenantError('INVALID_INPUT');
      const tenant = await tx.tenants.get(confirmation.tenantId);
      if (!tenant) throw new TenantError('NOT_FOUND');
      if (confirmation.consumedWorkflowId) {
        const existing = await tx.lifecycle.getWorkflow(confirmation.consumedWorkflowId);
        if (!existing || existing.tenantId !== tenant.id || existing.expectedTenantVersion !== confirmation.expectedTenantVersion) throw new TenantError('CONFLICT');
        if (existing.state === 'COMPLETE') {
          const replay: PurgeRequestView = {
            status: 'REPLAYED', workflowId: existing.id, state: 'COMPLETED', version: existing.version,
            ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
          };
          await completeLifecycleIdempotency(tx, claim, replay);
          return { ...replay, tenantId: confirmation.tenantId, expectedTenantVersion: confirmation.expectedTenantVersion };
        }
        if (!(tenant.localState === 'PURGING' && tenant.version === confirmation.expectedTenantVersion + 1)
          && !(tenant.localState === 'ARCHIVED' && tenant.version === confirmation.expectedTenantVersion)) throw new TenantError('VERSION_CONFLICT');
        if (tenant.localState === 'ARCHIVED') {
          assertPurgeEligible(tenant);
          const record = await tx.lifecycle.getRecord(tenant.id);
          if (!record || record.version !== tenant.version || !record.purgeEligibleAt || Date.parse(record.purgeEligibleAt) > now) throw new TenantError('CONFLICT');
          if ((await tx.tenants.listTreePage(tenant.id, 'children', false, null, 1)).length > 0) throw new TenantError('CONFLICT');
        }
        const replay: PurgeRequestView = {
          status: 'REPLAYED', workflowId: existing.id, state: purgeJobState(existing.state), version: existing.version,
          ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
        };
        await completeLifecycleIdempotency(tx, claim, replay);
        return { ...replay, tenantId: confirmation.tenantId, expectedTenantVersion: confirmation.expectedTenantVersion };
      }
      if (Date.parse(confirmation.expiresAt) <= now) throw new TenantError('CONFLICT');
      if (tenant.version !== confirmation.expectedTenantVersion) throw new TenantError('VERSION_CONFLICT');
      assertPurgeEligible(tenant);
      const record = await tx.lifecycle.getRecord(tenant.id);
      if (!record || record.version !== tenant.version || !record.purgeEligibleAt || Date.parse(record.purgeEligibleAt) > now) {
        throw new TenantError('CONFLICT');
      }
          if ((await tx.tenants.listTreePage(tenant.id, 'children', false, null, 1)).length > 0) throw new TenantError('CONFLICT');
      const createdAt = new Date(now).toISOString();
      const workflow: TenantPurgeWorkflow = {
        id: this.options.nextId(), tenantId: tenant.id, initiatorSubjectId: actor.subjectId,
        initiatorSessionRef: actor.sessionRef, authorizedSubjectId: actor.subjectId, confirmationId,
        moduleHooks: this.moduleHooks,
        expectedTenantVersion: tenant.version, state: 'PENDING', step: 'CHECK_CHILDREN', resumeStep: null, securityIntentId: null,
        cursor: 0, attempt: 0, owner: null, leaseUntil: null, version: 1,
        createdAt, updatedAt: createdAt,
      };
      if (workflow.id.length > 80) throw new TenantError('INVALID_INPUT');
      const outcome = await tx.lifecycle.consumeConfirmationAndCreateWorkflow(confirmationId, {
        id: workflow.id, tenantId: workflow.tenantId, initiatorSubjectId: workflow.initiatorSubjectId,
        initiatorSessionRef: workflow.initiatorSessionRef, authorizedSubjectId: workflow.authorizedSubjectId,
        confirmationId, moduleHooks: workflow.moduleHooks, expectedTenantVersion: workflow.expectedTenantVersion,
        ...(options?.requestId === undefined ? {} : { requestId: options.requestId }), createdAt: workflow.createdAt,
      });
      if (outcome.status === 'CREATED') {
        await emit(tx, this.options.nextId, actor, tenant, 'tenant.purge.requested', workflow.createdAt, workflow.id, options?.requestId);
      }
      const accepted = await readCurrentPurgeRequest(tx, outcome.workflowId,
        outcome.status === 'CREATED' ? 'PENDING' : 'REPLAYED', options?.requestId,
        confirmation.tenantId, confirmation.expectedTenantVersion);
      await completeLifecycleIdempotency(tx, claim, accepted);
      return { ...accepted, tenantId: confirmation.tenantId, expectedTenantVersion: confirmation.expectedTenantVersion };
    });
    if (request.state === 'COMPLETED') return request;
    const outcome = await this.options.purgeStarter.start(actor, request.workflowId, request.tenantId, request.expectedTenantVersion);
    return { ...request, status: outcome === 'PENDING' ? 'PENDING' : request.status === 'REPLAYED' ? 'REPLAYED' : 'STARTED' };
  }
}

async function requireTenant(tx: TenantLifecycleTransactionScope, tenantId: string, expectedVersion: number): Promise<Tenant> {
  const tenant = await tx.tenants.get(tenantId);
  if (!tenant) throw new TenantError('NOT_FOUND');
  if (tenant.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
  return tenant;
}

type LifecycleIdempotencyOperation = 'activate' | 'deactivate' | 'archive' | 'restore' | 'preparePurge' | 'confirmPurge';
type LifecycleIdempotencyClaim =
  | { readonly status: 'CLAIMED'; readonly key: { readonly subjectId: string; readonly scope: string; readonly operation: string; readonly key: string };
      readonly inputHash: string; readonly ownerToken: string }
  | { readonly status: 'REPLAY'; readonly resultRef: string }
  | null;

function assertLifecycleRequest(requestId?: string, idempotency?: TenantLifecycleIdempotencyInput): void {
  if (requestId !== undefined && !isIdentifier(requestId)) throw new TenantError('INVALID_INPUT');
  if (idempotency !== undefined && (!isIdentifier(idempotency.key) || !/^[a-f0-9]{64}$/.test(idempotency.inputHash))) {
    throw new TenantError('INVALID_INPUT');
  }
}

async function claimLifecycleIdempotency(tx: TenantLifecycleTransactionScope, actor: TenantContext,
  operation: LifecycleIdempotencyOperation, input?: TenantLifecycleIdempotencyInput): Promise<LifecycleIdempotencyClaim> {
  if (!input) return null;
  const key = { subjectId: actor.subjectId, scope: 'tenant.lifecycle', operation, key: input.key };
  const claim = await tx.lifecycle.claimIdempotency(key, input.inputHash);
  if (claim.status === 'IN_PROGRESS') throw new TenantError('RETRYABLE_CONFLICT');
  if (claim.status === 'COMPLETE') return { status: 'REPLAY', resultRef: claim.resultRef };
  return { status: 'CLAIMED', key, inputHash: input.inputHash, ownerToken: claim.ownerToken };
}

async function completeLifecycleIdempotency(tx: TenantLifecycleTransactionScope, claim: LifecycleIdempotencyClaim,
  result: Tenant | PurgeConfirmationView | PurgeRequestView): Promise<void> {
  if (claim?.status === 'CLAIMED') {
    await tx.lifecycle.completeIdempotency(claim.key, claim.inputHash, claim.ownerToken, JSON.stringify(result));
  }
}

async function readCurrentPurgeRequest(tx: TenantLifecycleTransactionScope, workflowId: string, status: PurgeRequestView['status'],
  requestId: string | undefined, tenantId: string, expectedTenantVersion: number): Promise<PurgeRequestView> {
  const workflow = await tx.lifecycle.getWorkflow(workflowId);
  if (!workflow || workflow.tenantId !== tenantId || workflow.expectedTenantVersion !== expectedTenantVersion ||
      !Number.isSafeInteger(workflow.version) || workflow.version < 1) throw new TenantError('CONFLICT');
  return {
    workflowId, status, state: purgeJobState(workflow.state), version: workflow.version,
    ...(requestId === undefined ? {} : { requestId }),
  };
}

function purgeJobState(state: TenantPurgeWorkflow['state']): PurgeRequestView['state'] {
  return state === 'COMPLETE' ? 'COMPLETED' : state;
}

function parsePurgeRequestSnapshot(value: string): PurgeRequestView {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new TenantError('CONFLICT'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TenantError('CONFLICT');
  const request = parsed as Partial<PurgeRequestView>;
  if (!isIdentifier(request.workflowId ?? '') || !['STARTED', 'PENDING', 'REPLAYED'].includes(request.status ?? '')
    || !['PENDING', 'RUNNING', 'BLOCKED_AUTH', 'CONFLICT', 'UNKNOWN', 'FAILED', 'COMPLETED'].includes(request.state ?? '')
    || !Number.isSafeInteger(request.version) || request.version! < 1
    || (request.requestId !== undefined && !isIdentifier(request.requestId))) throw new TenantError('CONFLICT');
  return request as PurgeRequestView;
}

function assertPurgeEligible(tenant: Tenant): void {
  if (tenant.localState !== 'ARCHIVED' || tenant.provisioningState !== 'READY') throw new TenantError('INVALID_PARENT_STATE');
}

function parseTenantSnapshot(value: string, expectedTenantId: string): Tenant {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new TenantError('CONFLICT'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TenantError('CONFLICT');
  const tenant = parsed as Partial<Tenant>;
  if (tenant.id !== expectedTenantId || typeof tenant.name !== 'string' ||
      !(tenant.parentId === null || typeof tenant.parentId === 'string') ||
      !['ACTIVE', 'INACTIVE', 'ARCHIVED', 'PURGING', 'PURGED'].includes(tenant.localState ?? '') ||
      !['PENDING', 'PROVISIONING', 'READY', 'FAILED'].includes(tenant.provisioningState ?? '') ||
      !['SHARED', 'DEDICATED'].includes(tenant.isolationMode ?? '') ||
      !Number.isSafeInteger(tenant.version) || tenant.version! < 1) throw new TenantError('CONFLICT');
  return tenant as Tenant;
}

function parsePurgeConfirmationSnapshot(value: string, expectedTenantId: string): PurgeConfirmationView {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new TenantError('CONFLICT'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TenantError('CONFLICT');
  const confirmation = parsed as Partial<PurgeConfirmationView>;
  if (confirmation.tenantId !== expectedTenantId || !isIdentifier(confirmation.confirmationId ?? '')
    || !Number.isSafeInteger(confirmation.expectedTenantVersion) || confirmation.expectedTenantVersion! < 1
    || typeof confirmation.purgeEligibleAt !== 'string' || !Number.isFinite(Date.parse(confirmation.purgeEligibleAt))
    || typeof confirmation.expiresAt !== 'string' || !Number.isFinite(Date.parse(confirmation.expiresAt))) throw new TenantError('CONFLICT');
  return confirmation as PurgeConfirmationView;
}

function assertCommand(actor: TenantContext, tenantId: string, expectedVersion: number): void {
  assertActor(actor);
  if (!isIdentifier(tenantId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || expectedVersion > 2_147_483_647) {
    throw new TenantError('INVALID_INPUT');
  }
}

function assertActor(actor: TenantContext): void {
  if (!actor || typeof actor !== 'object' || !isIdentifier(actor.subjectId) || !isIdentifier(actor.sessionRef)
    || (actor.selectedTenantId !== null && !isIdentifier(actor.selectedTenantId))
    || !Number.isSafeInteger(actor.identityVersion) || actor.identityVersion < 1
    || !Number.isFinite(Date.parse(actor.verifiedAt))) {
    throw new TenantError('UNTRUSTED_CONTEXT');
  }
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

function canonicalNow(clock: Clock): string {
  const time = Date.parse(clock.now());
  if (!Number.isFinite(time)) throw new TenantError('INVALID_INPUT');
  return new Date(time).toISOString();
}

async function emit(tx: TenantLifecycleTransactionScope,
  nextId: () => string, actor: TenantContext, tenant: Tenant,
  type: 'tenant.activated' | 'tenant.deactivated' | 'tenant.archived' | 'tenant.restored' | 'tenant.purge.requested',
  occurredAt: string, workflowId?: string, requestId?: string): Promise<void> {
  const eventId = nextId();
  await tx.appendAudit({ eventId, aggregateId: AUDIT_AGGREGATE(tenant.id), aggregateVersion: tenant.version,
    actorId: actor.subjectId, action: type, requestId: requestId ?? eventId, occurredAt });
  await tx.appendOutbox({ eventId, aggregateId: AUDIT_AGGREGATE(tenant.id), aggregateVersion: tenant.version,
    type, payload: { tenantId: tenant.id, localState: type === 'tenant.purge.requested' ? 'PURGING' : tenant.localState, version: tenant.version,
      ...(workflowId ? { workflowId } : {}) }, occurredAt });
}

\n