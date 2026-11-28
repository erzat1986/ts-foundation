import { TenantError } from '../model/error.js';
import type { TenantContext } from '../model/identity.js';
import type { ProvisioningPlan, PutProvisioningPlanCommand } from '../model/provisioning-plan.js';
import type { Clock } from '../ports/index.js';
import type { ProvisioningPlanUnitOfWork } from '../ports/provisioning-plan.js';
import { snapshotProvisioningPlanCommand } from '../policies/provisioning-plan.js';

const ACTION = 'tenant:provision';

export interface ProvisioningPlanServiceOptions {
  readonly uow: ProvisioningPlanUnitOfWork;
  readonly nextId: () => string;
  readonly clock: Clock;
}

export class ProvisioningPlanService {
  constructor(private readonly options: ProvisioningPlanServiceOptions) {}

  async put(actor: TenantContext, command: PutProvisioningPlanCommand): Promise<ProvisioningPlan> {
    const actorSnapshot = snapshotActor(actor);
    const commandSnapshot = snapshotProvisioningPlanCommand(command);
    if (!isValidActor(actorSnapshot) || !commandSnapshot) throw new TenantError('INVALID_INPUT');

    return this.options.uow.transaction(async tx => {
      await tx.management.checkManagement(actorSnapshot, commandSnapshot.tenantId, ACTION);
      await tx.plans.lockTenant(commandSnapshot.tenantId);
      const state = await tx.plans.getProvisioningState(commandSnapshot.tenantId);
      if (state === null) throw new TenantError('NOT_FOUND');
      if (state !== 'PENDING' && state !== 'FAILED') throw new TenantError('CONFLICT');
      await tx.plans.assertNoActiveWorkflow(commandSnapshot.tenantId);
      await tx.plans.assertNoUnknownExternalResource(commandSnapshot.tenantId);

      const current = await tx.plans.getCurrent(commandSnapshot.tenantId);
      if ((current?.version ?? null) !== commandSnapshot.expectedVersion) throw new TenantError('VERSION_CONFLICT');
      const version = (current?.version ?? 0) + 1;
      if (!Number.isSafeInteger(version)) throw new TenantError('CONFLICT');
      const createdAt = this.options.clock.now();
      if (!Number.isFinite(Date.parse(createdAt))) throw new TenantError('INVALID_INPUT');
      const plan: ProvisioningPlan = Object.freeze({
        tenantId: commandSnapshot.tenantId,
        version,
        targetKind: commandSnapshot.targetKind,
        providerId: commandSnapshot.providerId,
        targetRef: commandSnapshot.targetRef,
        migrationPolicyId: commandSnapshot.migrationPolicyId,
        routes: commandSnapshot.routes,
        createdAt,
      });
      const eventId = this.options.nextId();
      const occurredAt = createdAt;
      const audit = { eventId, aggregateId: commandSnapshot.tenantId, aggregateVersion: version, actorId: actorSnapshot.subjectId,
        action: 'tenant.provisioning-plan.put', requestId: eventId, occurredAt };
      await tx.plans.putVersioned(plan, current?.version ?? null, audit);
      await tx.appendAudit(audit);
      await tx.appendOutbox({ eventId, aggregateId: commandSnapshot.tenantId, aggregateVersion: version,
        type: 'tenant.provisioning-plan.updated', payload: { tenantId: commandSnapshot.tenantId, version }, occurredAt });
      return plan;
    });
  }
}

function snapshotActor(value: unknown): unknown {
  try {
    if (!value || typeof value !== 'object') return null;
    const actor = value as Partial<TenantContext>;
    return Object.freeze({
      subjectId: actor.subjectId,
      sessionRef: actor.sessionRef,
      identityVersion: actor.identityVersion,
      verifiedAt: actor.verifiedAt,
      selectedTenantId: actor.selectedTenantId,
    });
  } catch {
    return null;
  }
}

function isValidActor(value: unknown): value is TenantContext {
  if (!value || typeof value !== 'object') return false;
  const actor = value as Partial<TenantContext>;
  return typeof actor.subjectId === 'string' && actor.subjectId.length > 0 && actor.subjectId.length <= 200
    && actor.subjectId.trim() === actor.subjectId
    && typeof actor.sessionRef === 'string' && actor.sessionRef.length > 0 && actor.sessionRef.length <= 200
    && Number.isSafeInteger(actor.identityVersion) && Number(actor.identityVersion) > 0
    && typeof actor.verifiedAt === 'string' && Number.isFinite(Date.parse(actor.verifiedAt))
    && (actor.selectedTenantId === null || typeof actor.selectedTenantId === 'string');
}
