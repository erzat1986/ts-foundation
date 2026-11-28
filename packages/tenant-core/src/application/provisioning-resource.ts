import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { ProvisioningPlan } from '../model/provisioning-plan.js';
import type { ProvisioningResource, ProvisioningResourceStep } from '../model/provisioning-resource.js';
import type { ProvisioningExecutionLease } from '../model/provisioning-workflow.js';
import type { Clock } from '../ports/index.js';
import type { ProvisioningEvidenceOutcome, ProvisioningProviderInput, ProvisioningProviderOutcome, ProvisioningResourceProvider, ProvisioningResourceTransactionScope, ProvisioningResourceUnitOfWork } from '../ports/provisioning-resource.js';
import { deriveProvisioningOperationKey, isSafeProvisioningIdentifier, normalizeProvisioningEvidenceOutcome, normalizeProvisioningOutcome, transitionProvisioningResource } from '../policies/provisioning-resource.js';

const ACTION = 'tenant:provision';

export interface ProvisioningResourceServiceOptions {
  readonly uow: ProvisioningResourceUnitOfWork;
  readonly provider: ProvisioningResourceProvider;
  readonly clock: Clock;
  readonly nextId: () => string;
}

export class ProvisioningResourceService {
  constructor(private readonly options: ProvisioningResourceServiceOptions) {}

  async createResource(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource> {
    actor = snapshotActorContext(actor);
    const prepared = await this.prepare(actor, workflowId, 'CREATE', lease);
    if (prepared.done) return prepared.record;
    if (prepared.waitForReconcile) return prepared.record;
    const outcome = await callProvider(() => this.options.provider.create(prepared.input));
    return this.recordOutcome(actor, prepared.record, outcome, 'CREATE', lease);
  }

  async reconcileCreate(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource> {
    actor = snapshotActorContext(actor);
    const prepared = await this.loadLatest(actor, workflowId, lease);
    if (prepared.plan.targetKind !== 'CREATE_NEW' || prepared.record?.step !== 'CREATE'
      || !['PENDING', 'CREATE_UNKNOWN', 'UNKNOWN'].includes(prepared.record.status)) throw new TenantError('CONFLICT');
    const outcome = await callProvider(() => this.options.provider.lookup(inputFor(prepared.record!, lease)));
    return this.recordOutcome(actor, prepared.record, outcome, 'CREATE', lease);
  }

  /** Verifies opaque external evidence and records one CREATE decision without advancing the workflow. */
  async reconcileCreateWithEvidence(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease,
    evidenceRef: string): Promise<ProvisioningResource> {
    actor = snapshotActorContext(actor);
    if (!isSafeEvidenceReference(evidenceRef)) throw new TenantError('INVALID_INPUT');
    const prepared = await this.loadLatest(actor, workflowId, lease);
    const current = prepared.record;
    if (!current) throw new TenantError('NOT_FOUND');
    if (prepared.plan.targetKind !== 'CREATE_NEW' || current.step !== 'CREATE'
      || !['CREATE_UNKNOWN', 'UNKNOWN', 'RESOURCE_CONFIRMED'].includes(current.status)) throw new TenantError('CONFLICT');

    let outcome: ProvisioningEvidenceOutcome = { status: 'UNKNOWN' };
    try {
      const reconcile = this.options.provider.reconcileCreate;
      if (typeof reconcile === 'function') {
        outcome = normalizeProvisioningEvidenceOutcome(await reconcile.call(this.options.provider, inputFor(current, lease), evidenceRef));
      }
    } catch { /* External evidence lookup is read-only; any unclassified failure remains ambiguous. */ }

    if (current.status === 'RESOURCE_CONFIRMED') {
      if (outcome.status !== 'CONFIRMED' || current.proof === null || typeof current.proof !== 'object'
        || Array.isArray(current.proof) || (current.proof as Record<string, unknown>).evidenceDigest !== outcome.evidenceDigest) {
        throw new TenantError('CONFLICT');
      }
      return this.validateEvidenceReplay(actor, current, lease);
    }

    const status: ProvisioningResource['status'] = outcome.status === 'CONFIRMED' ? 'RESOURCE_CONFIRMED'
      : outcome.status === 'FAILED_NO_EFFECT' ? 'FAILED' : 'CREATE_UNKNOWN';
    const durableOutcome: ProvisioningResource['outcome'] = outcome.status === 'CONFIRMED' ? 'CONFIRMED'
      : outcome.status === 'FAILED_NO_EFFECT' ? 'FAILED_NO_EFFECT' : 'UNKNOWN';
    const evidenceDigest = outcome.evidenceDigest;
    const proof = outcome.status === 'CONFIRMED'
      ? { ...outcome.proof, evidenceDigest }
      : evidenceDigest ? { evidenceDigest } : {};
    const next = transitionProvisioningResource(current, {
      status, outcome: durableOutcome,
      resourceRef: outcome.status === 'CONFIRMED' ? outcome.resourceRef : current.resourceRef,
      ownership: outcome.status === 'CONFIRMED' ? outcome.ownership : current.ownership,
      receiptRef: current.receiptRef,
      runtimeSecretRef: outcome.status === 'CONFIRMED' ? outcome.runtimeSecretRef : current.runtimeSecretRef,
      proof,
    }, this.now());
    return this.persistTransition(actor, current, next, lease, 'reconciled', {
      actorSubjectId: actor.subjectId, outcome: durableOutcome, ...(evidenceDigest ? { evidenceDigest } : {}),
    });
  }

  async adoptExisting(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource> {
    actor = snapshotActorContext(actor);
    const prepared = await this.prepare(actor, workflowId, 'ADOPT', lease);
    if (prepared.done) return prepared.record;
    if (prepared.waitForReconcile) return prepared.record;
    const outcome = await callProvider(() => this.options.provider.adopt(prepared.input));
    return this.recordOutcome(actor, prepared.record, outcome, 'ADOPT', lease);
  }

  async applyApprovedMigrations(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource> {
    actor = snapshotActorContext(actor);
    const prepared = await this.prepare(actor, workflowId, 'MIGRATE', lease);
    if (prepared.done) return prepared.record;
    if (prepared.waitForReconcile) throw new TenantError('CONFLICT');
    const outcome = await callProvider(() => this.options.provider.applyApprovedMigrations({ ...prepared.input, migrationPolicyId: prepared.plan.migrationPolicyId }));
    return this.recordOutcome(actor, prepared.record, outcome, 'MIGRATE', lease);
  }

  async verifyResource(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource> {
    actor = snapshotActorContext(actor);
    const prepared = await this.prepare(actor, workflowId, 'VERIFY', lease);
    if (prepared.done) return prepared.record;
    if (prepared.waitForReconcile) throw new TenantError('CONFLICT');
    const outcome = await callProvider(() => this.options.provider.verify({ ...prepared.input, migrationPolicyId: prepared.plan.migrationPolicyId }));
    return this.recordOutcome(actor, prepared.record, outcome, 'VERIFY', lease);
  }

  /** Only narrows a step to UNKNOWN. It cannot assert success or attach caller-supplied proof. */
  async recordUnknown(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<ProvisioningResource> {
    actor = snapshotActorContext(actor);
    const latest = await this.loadLatest(actor, workflowId, lease);
    if (!latest.record) throw new TenantError('NOT_FOUND');
    if (latest.record.status === 'UNKNOWN' || latest.record.status === 'CREATE_UNKNOWN') return latest.record;
    if (!['PENDING', 'MIGRATING', 'VERIFYING'].includes(latest.record.status)) throw new TenantError('CONFLICT');
    const unknown = transitionProvisioningResource(latest.record, {
      status: latest.record.step === 'CREATE' ? 'CREATE_UNKNOWN' : 'UNKNOWN',
      outcome: 'UNKNOWN', resourceRef: latest.record.resourceRef, ownership: latest.record.ownership,
      receiptRef: latest.record.receiptRef, runtimeSecretRef: latest.record.runtimeSecretRef, proof: latest.record.proof,
    }, this.now());
    return this.persistTransition(actor, latest.record, unknown, lease);
  }

  private async prepare(actor: TenantContext, workflowId: string, step: ProvisioningResourceStep, lease: ProvisioningExecutionLease): Promise<PreparedStep> {
    const actorSnapshot = snapshotActor(actor);
    if (!isValidActor(actorSnapshot) || !isSafeProvisioningIdentifier(workflowId)) throw new TenantError('INVALID_INPUT');
    assertLease(lease, workflowId);
    return this.options.uow.transaction(async tx => {
      const { plan, workflow } = await authorizedContext(tx, actorSnapshot, workflowId, lease);
      if (step === 'CREATE' && plan.targetKind !== 'CREATE_NEW') throw new TenantError('INVALID_INPUT');
      if (step === 'ADOPT' && plan.targetKind !== 'ADOPT_EXISTING') throw new TenantError('INVALID_INPUT');
      const latest = await tx.resources.getLatest(workflowId);
      const prior = latest?.step === step ? latest : null;
      if (step === 'CREATE' && prior) {
        if (prior.status === 'RESOURCE_CONFIRMED') return { done: true, record: prior };
        if (prior.status === 'PENDING' || prior.status === 'CREATE_UNKNOWN' || prior.status === 'UNKNOWN') {
          const waiting = prior.status === 'PENDING'
            ? transitionProvisioningResource(prior, { status: 'CREATE_UNKNOWN', outcome: 'UNKNOWN', resourceRef: null, ownership: null, receiptRef: null, runtimeSecretRef: null, proof: {} }, this.now())
            : prior;
          if (waiting !== prior) await persistResourceTransition(tx, this.options.nextId, actorSnapshot.subjectId, prior, waiting, lease);
          return { done: false, waitForReconcile: true, record: waiting };
        }
        if (!(prior.status === 'FAILED' && prior.outcome === 'FAILED_NO_EFFECT')) throw new TenantError('CONFLICT');
      }
      if (step === 'ADOPT' && prior?.status === 'ADOPTED_EXTERNAL') return { done: true, record: prior };
      if (step === 'ADOPT' && prior?.status === 'UNKNOWN') {
        return { done: false, waitForReconcile: true, record: prior };
      }
      if (step === 'MIGRATE' && latest?.status === 'MIGRATED') return { done: true, record: latest };
      if (step === 'MIGRATE' && latest?.step === 'MIGRATE' && ['MIGRATING', 'UNKNOWN'].includes(latest.status)) {
        return { done: false, record: latest, plan, input: inputFor(latest, lease) };
      }
      const retryFailedMigration = step === 'MIGRATE' && latest?.step === 'MIGRATE'
        && latest.status === 'FAILED' && latest.outcome === 'FAILED_NO_EFFECT';
      if (step === 'MIGRATE' && (!latest || !['RESOURCE_CONFIRMED', 'ADOPTED_EXTERNAL'].includes(latest.status) && !retryFailedMigration)) throw new TenantError('CONFLICT');
      if (step === 'VERIFY' && latest?.status === 'VERIFIED') return { done: true, record: latest };
      if (step === 'VERIFY' && latest?.step === 'VERIFY' && ['VERIFYING', 'UNKNOWN'].includes(latest.status)) {
        return { done: false, record: latest, plan, input: inputFor(latest, lease) };
      }
      const retryFailedVerification = step === 'VERIFY' && latest?.step === 'VERIFY'
        && latest.status === 'FAILED' && latest.outcome === 'FAILED_NO_EFFECT';
      if (step === 'VERIFY' && latest?.status !== 'MIGRATED' && !retryFailedVerification) throw new TenantError('CONFLICT');
      if (step === 'ADOPT' && prior && !['PENDING', 'FAILED'].includes(prior.status)) throw new TenantError('CONFLICT');

      const attempt = prior?.status === 'FAILED' && prior.outcome === 'FAILED_NO_EFFECT' ? prior.attempt + 1 : prior?.attempt ?? 1;
      if (!Number.isSafeInteger(attempt) || attempt > 1000) throw new TenantError('CONFLICT');
      const operationKey = deriveProvisioningOperationKey(workflow.id, workflow.planVersion!, step, attempt);
      const now = this.now();
      const status = step === 'MIGRATE' ? 'MIGRATING' : step === 'VERIFY' ? 'VERIFYING' : 'PENDING';
      const record: ProvisioningResource = Object.freeze({
        workflowId: workflow.id, tenantId: workflow.tenantId, planVersion: workflow.planVersion!, step, attempt,
        sequence: (latest?.sequence ?? 0) + 1, operationKey, providerId: plan.providerId, targetRef: plan.targetRef,
        targetKind: plan.targetKind, status, outcome: null, resourceRef: latest?.resourceRef ?? null,
        ownership: latest?.ownership ?? null, receiptRef: null, runtimeSecretRef: latest?.runtimeSecretRef ?? null,
        proof: {}, version: 1, createdAt: now, updatedAt: now,
      });
      await tx.resources.create(record, actorSnapshot.subjectId, lease);
      await emit(tx, this.options.nextId, actorSnapshot.subjectId, record, 'intent', now);
      return { done: false, record, plan, input: inputFor(record, lease) };
    });
  }

  private async loadLatest(actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease): Promise<{ readonly record: ProvisioningResource | null; readonly plan: ProvisioningPlan }> {
    const actorSnapshot = snapshotActor(actor);
    if (!isValidActor(actorSnapshot) || !isSafeProvisioningIdentifier(workflowId)) throw new TenantError('INVALID_INPUT');
    assertLease(lease, workflowId);
    return this.options.uow.transaction(async tx => {
      const { plan } = await authorizedContext(tx, actorSnapshot, workflowId, lease);
      const record = await tx.resources.getLatest(workflowId);
      if (!record) throw new TenantError('NOT_FOUND');
      return { record, plan };
    });
  }

  private async recordOutcome(actor: TenantContext, record: ProvisioningResource, raw: ProvisioningProviderOutcome, step: ProvisioningResourceStep, lease: ProvisioningExecutionLease): Promise<ProvisioningResource> {
    const actorSnapshot = snapshotActor(actor);
    if (!isValidActor(actorSnapshot)) throw new TenantError('INVALID_INPUT');
    const outcome = normalizeProvisioningOutcome(raw);
    let status: ProvisioningResource['status'];
    if (outcome.status === 'UNKNOWN') status = step === 'CREATE' ? 'CREATE_UNKNOWN' : 'UNKNOWN';
    else if (outcome.status === 'FAILED_NO_EFFECT') status = 'FAILED';
    else if (step === 'CREATE' && outcome.ownership === 'CREATED_BY_JOB' && outcome.resourceRef && outcome.runtimeSecretRef) status = 'RESOURCE_CONFIRMED';
    else if (step === 'ADOPT' && outcome.ownership === 'ADOPTED_EXTERNAL' && outcome.resourceRef && outcome.runtimeSecretRef) status = 'ADOPTED_EXTERNAL';
    else if (step === 'MIGRATE' && matchesExistingResource(outcome, record)) status = 'MIGRATED';
    else if (step === 'VERIFY' && matchesExistingResource(outcome, record)) status = 'VERIFIED';
    else status = step === 'CREATE' ? 'CREATE_UNKNOWN' : 'UNKNOWN';
    const durableOutcome = status === 'FAILED' ? 'FAILED_NO_EFFECT'
      : status === 'UNKNOWN' || status === 'CREATE_UNKNOWN' ? 'UNKNOWN' : 'CONFIRMED';
    const next = transitionProvisioningResource(record, {
      status, outcome: durableOutcome,
      resourceRef: outcome.resourceRef ?? record.resourceRef,
      ownership: outcome.ownership ?? record.ownership,
      receiptRef: outcome.receiptRef ?? null,
      runtimeSecretRef: outcome.runtimeSecretRef ?? record.runtimeSecretRef,
      proof: status === 'UNKNOWN' || status === 'CREATE_UNKNOWN' ? {} : outcome.proof ?? {},
    }, this.now());
    return this.persistTransition(actorSnapshot, record, next, lease);
  }

  private async persistTransition(actor: TenantContext, current: ProvisioningResource, next: ProvisioningResource, lease: ProvisioningExecutionLease,
    event = next.status.toLowerCase(), details: Readonly<Record<string, string | number | boolean | null>> = {}): Promise<ProvisioningResource> {
    return this.options.uow.transaction(async tx => {
      const { workflow } = await authorizedContext(tx, actor, current.workflowId, lease);
      if (workflow.tenantId !== current.tenantId || workflow.planVersion !== current.planVersion) throw new TenantError('VERSION_CONFLICT');
      if (event === 'reconciled') {
        const latest = await tx.resources.getLatest(current.workflowId);
        if (!latest || latest.sequence !== current.sequence || latest.version !== current.version || latest.operationKey !== current.operationKey) {
          throw new TenantError('VERSION_CONFLICT');
        }
      }
      await tx.resources.compareAndSet(next, current.version, actor.subjectId, lease);
      await emit(tx, this.options.nextId, actor.subjectId, next, event, next.updatedAt, details);
      return next;
    });
  }

  private async validateEvidenceReplay(actor: TenantContext, current: ProvisioningResource,
    lease: ProvisioningExecutionLease): Promise<ProvisioningResource> {
    return this.options.uow.transaction(async tx => {
      const { workflow, plan } = await authorizedContext(tx, actor, current.workflowId, lease);
      const latest = await tx.resources.getLatest(current.workflowId);
      if (workflow.tenantId !== current.tenantId || workflow.planVersion !== current.planVersion
        || plan.targetKind !== 'CREATE_NEW' || !latest || latest.sequence !== current.sequence
        || latest.version !== current.version || latest.operationKey !== current.operationKey) throw new TenantError('VERSION_CONFLICT');
      return latest;
    });
  }


  private now(): string {
    const value = this.options.clock.now();
    if (!Number.isFinite(Date.parse(value))) throw new TenantError('INVALID_INPUT');
    return value;
  }
}

function matchesExistingResource(
  outcome: ProvisioningProviderOutcome,
  record: ProvisioningResource,
): boolean {
  const hasStepEvidence = Boolean(outcome.receiptRef) || Object.keys(outcome.proof ?? {}).length > 0;
  return hasStepEvidence
    && (outcome.resourceRef === undefined || outcome.resourceRef === record.resourceRef)
    && (outcome.ownership === undefined || outcome.ownership === record.ownership)
    && record.resourceRef !== null && record.ownership !== null;
}

type PreparedStep =
  | { readonly done: true; readonly record: ProvisioningResource }
  | { readonly done: false; readonly waitForReconcile: true; readonly record: ProvisioningResource }
  | { readonly done: false; readonly waitForReconcile?: false; readonly record: ProvisioningResource; readonly plan: ProvisioningPlan; readonly input: ProvisioningProviderInput };

async function authorizedContext(tx: ProvisioningResourceTransactionScope, actor: TenantContext, workflowId: string, lease: ProvisioningExecutionLease) {
  assertLease(lease, workflowId);
  await tx.resources.assertExecutionLease(actor.subjectId, lease);
  const workflow = await tx.workflows.get(workflowId);
  if (!workflow) throw new TenantError('NOT_FOUND');
  if (workflow.authorizedSubjectId !== actor.subjectId) throw new TenantError('FORBIDDEN');
  if (workflow.state !== 'RUNNING') throw new TenantError('CONFLICT');
  if (workflow.owner !== lease.owner || workflow.attempt !== lease.attempt) throw new TenantError('LEASE_LOST');
  await tx.management.checkManagement(actor, workflow.tenantId, ACTION);
  if (workflow.type !== 'PROVISION' || !Number.isSafeInteger(workflow.planVersion) || workflow.planVersion === null) throw new TenantError('CONFLICT');
  const plan = await tx.plans.get(workflow.tenantId, workflow.planVersion);
  if (!plan || plan.tenantId !== workflow.tenantId || plan.version !== workflow.planVersion) throw new TenantError('VERSION_CONFLICT');
  return { workflow, plan };
}

async function callProvider(operation: () => Promise<ProvisioningProviderOutcome>): Promise<ProvisioningProviderOutcome> {
  try { return normalizeProvisioningOutcome(await operation()); } catch (error) {
    if (error instanceof TenantError) throw error;
    return { status: 'UNKNOWN' };
  }
}

function inputFor(record: ProvisioningResource, lease: ProvisioningExecutionLease): ProvisioningProviderInput {
  return { workflowId: record.workflowId, tenantId: record.tenantId, planVersion: record.planVersion,
    operationKey: record.operationKey, providerId: record.providerId, targetRef: record.targetRef, lease };
}

async function persistResourceTransition(tx: ProvisioningResourceTransactionScope, nextId: () => string, actorId: string,
  current: ProvisioningResource, next: ProvisioningResource, lease: ProvisioningExecutionLease): Promise<void> {
  await tx.resources.compareAndSet(next, current.version, actorId, lease);
  await emit(tx, nextId, actorId, next, next.status.toLowerCase(), next.updatedAt);
}

function assertLease(lease: ProvisioningExecutionLease, workflowId: string): void {
  if (!lease || lease.id !== workflowId || !isSafeProvisioningIdentifier(lease.owner)
    || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1) throw new TenantError('INVALID_LEASE');
}

async function emit(tx: ProvisioningResourceTransactionScope, nextId: () => string, actorId: string,
  record: ProvisioningResource, event: string, occurredAt: string,
  details: Readonly<Record<string, string | number | boolean | null>> = {}): Promise<void> {
  const eventId = nextId();
  const aggregateId = `provisioning-resource:${record.workflowId}:${record.sequence}`;
  const payload = { workflowId: record.workflowId, tenantId: record.tenantId, planVersion: record.planVersion,
    operationKey: record.operationKey, sequence: record.sequence, step: record.step, status: record.status, ...details };
  await tx.appendAudit({ eventId, aggregateId, aggregateVersion: record.version, actorId, action: `tenant.provisioning-resource.${event}`, requestId: record.workflowId, occurredAt });
  await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: record.version, type: `tenant.provisioning-resource.${event}`, payload, occurredAt });
}

function isSafeEvidenceReference(value: unknown): value is string {
  return isSafeProvisioningIdentifier(value) && !/(?:^|:)(?:https?|file|postgres(?:ql)?):/i.test(value)
    && !/(?:secret|password|token|credential|dsn|connection)/i.test(value);
}

function snapshotActor(value: unknown): unknown {
  try {
    if (!value || typeof value !== 'object') return null;
    const actor = value as Partial<TenantContext>;
    return Object.freeze({ subjectId: actor.subjectId, sessionRef: actor.sessionRef, identityVersion: actor.identityVersion,
      verifiedAt: actor.verifiedAt, selectedTenantId: actor.selectedTenantId });
  } catch { return null; }
}

function isValidActor(value: unknown): value is TenantContext {
  if (!value || typeof value !== 'object') return false;
  const actor = value as Partial<TenantContext>;
  return isSafeProvisioningIdentifier(actor.subjectId) && isSafeProvisioningIdentifier(actor.sessionRef)
    && Number.isSafeInteger(actor.identityVersion) && Number(actor.identityVersion) > 0
    && typeof actor.verifiedAt === 'string' && Number.isFinite(Date.parse(actor.verifiedAt));
}
