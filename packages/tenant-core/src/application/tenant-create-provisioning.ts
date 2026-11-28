import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { Tenant, IsolationMode } from '../model/tenant.js';
import type { TenantContext } from '../model/identity.js';
import type { ProvisioningPlan } from '../model/provisioning-plan.js';
import type { Clock } from '../ports/index.js';
import type { TenantCreateProvisioningPlanFactory, TenantCreateProvisioningUnitOfWork } from '../ports/tenant-create-provisioning.js';
import { snapshotProvisioningPlanCommand } from '../policies/provisioning-plan.js';
import { assertCreateUnder } from '../policies/tenant-tree.js';

export interface CreateTenantAndProvisionCommand {
  readonly name: string;
  readonly parentId: string | null;
  readonly isolationMode: IsolationMode;
  readonly id?: string;
  readonly description?: string;
  readonly existingSourceId?: string;
  readonly idempotencyKey: string;
  readonly requestId: string;
}

/** 租户、初始开通计划、workflow及幂等结果必须共用一个事务。 */
export class TenantCreateProvisioningService {
  constructor(private readonly options: {
    readonly uow: TenantCreateProvisioningUnitOfWork;
    readonly planFactory: TenantCreateProvisioningPlanFactory;
    readonly hasher: { hash(value: string): Promise<string> };
    readonly clock: Clock;
    readonly nextId: () => string;
    readonly maxDepth?: number;
  }) {}

  async create(actor: TenantContext, command: CreateTenantAndProvisionCommand): Promise<Tenant> {
    actor = snapshotActorContext(actor);
    const input = snapshotCommand(command);
    const actorSnapshot = snapshotActor(actor);
    if (!input || !actorSnapshot) throw new TenantError('INVALID_INPUT');
    const inputHash = await this.options.hasher.hash(`tenant-create-provision:v1\n${JSON.stringify({
      name: input.name, parentId: input.parentId, isolationMode: input.isolationMode,
      id: input.id ?? null, description: input.description ?? null, existingSourceId: input.existingSourceId ?? null,
    })}`);
    if (!/^[a-f0-9]{64}$/.test(inputHash)) throw new TenantError('INVALID_INPUT');
    const key = { subjectId: actorSnapshot.subjectId, scope: 'tenant.create', operation: 'create-and-provision', key: input.idempotencyKey };
    const planFields = this.options.planFactory({ isolationMode: input.isolationMode,
      ...(input.existingSourceId === undefined ? {} : { existingSourceId: input.existingSourceId }) });
    const tenantId = input.id ?? this.options.nextId();
    const planCommand = snapshotProvisioningPlanCommand({ tenantId, expectedVersion: null, ...planFields });
    if (!planCommand) throw new TenantError('INVALID_INPUT');
    const workflowInputHash = await this.options.hasher.hash(`tenant-create-workflow:v1\n${tenantId}`);
    if (!/^[a-f0-9]{64}$/.test(workflowInputHash)) throw new TenantError('INVALID_INPUT');
    const workflowId = this.options.nextId();
    const occurredAt = this.options.clock.now();
    if (!Number.isFinite(Date.parse(occurredAt))) throw new TenantError('INVALID_INPUT');

    return this.options.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actorSnapshot);
      if (input.parentId === null) await tx.management.checkPlatform(actorSnapshot, 'tenant:create-root');
      else await tx.management.checkManagement(actorSnapshot, input.parentId, 'tenant:create-child');
      const claim = await tx.idempotency.claimIdempotency(key, inputHash);
      if (claim.status === 'IN_PROGRESS') throw new TenantError('RETRYABLE_CONFLICT');
      if (claim.status === 'COMPLETE') {
        const existing = await tx.tenants.get(claim.resultRef);
        if (!existing) throw new TenantError('CONFLICT');
        await tx.management.checkManagement(actorSnapshot, existing.id, 'tenant:provision');
        return existing;
      }

      await tx.tenants.lockTree();
      const lineage: string[] = [];
      if (input.parentId !== null) {
        const parent = await tx.tenants.get(input.parentId);
        if (!parent) throw new TenantError('NOT_FOUND');
        if (['ARCHIVED', 'PURGING', 'PURGED'].includes(parent.localState)) throw new TenantError('INVALID_PARENT_STATE');
        const ancestors = await tx.tenants.listAncestors(parent.id, this.options.maxDepth ?? 64);
        let expected = parent.parentId;
        for (const ancestor of ancestors) {
          if (ancestor.id !== expected) throw new TenantError('INVALID_TREE');
          expected = ancestor.parentId;
        }
        if (expected !== null) throw new TenantError('INVALID_TREE');
        lineage.push(parent.id, ...ancestors.map(item => item.id));
      }
      assertCreateUnder(tenantId, lineage, this.options.maxDepth ?? 64);
      const tenant: Tenant = { id: tenantId, parentId: input.parentId, name: input.name, isolationMode: input.isolationMode,
        localState: 'INACTIVE', provisioningState: 'PENDING', version: 1,
        ...(input.description === undefined ? {} : { description: input.description }) };
      await tx.tenants.insert(tenant);
      await tx.tenants.insertClosure(tenantId, input.parentId, lineage);
      await tx.management.checkManagement(actorSnapshot, tenantId, 'tenant:provision');

      const planVersion = 1;
      const plan: ProvisioningPlan = Object.freeze({ tenantId, version: planVersion,
        targetKind: planCommand.targetKind, providerId: planCommand.providerId, targetRef: planCommand.targetRef,
        migrationPolicyId: planCommand.migrationPolicyId, routes: planCommand.routes, createdAt: occurredAt });
      const planAudit = { eventId: this.options.nextId(), aggregateId: tenantId, aggregateVersion: planVersion,
        actorId: actorSnapshot.subjectId, action: 'tenant.provisioning-plan.put', requestId: input.requestId, occurredAt };
      await tx.plans.putVersioned(plan, null, planAudit);
      await tx.appendAudit(planAudit);
      await tx.appendOutbox({ eventId: planAudit.eventId, aggregateId: tenantId, aggregateVersion: planVersion,
        type: 'tenant.provisioning-plan.updated', payload: { tenantId, version: planVersion }, occurredAt });

      const createAudit = { eventId: this.options.nextId(), aggregateId: tenantId, aggregateVersion: 1,
        actorId: actorSnapshot.subjectId, action: 'tenant.create', requestId: input.requestId, occurredAt };
      await tx.appendAudit(createAudit);
      await tx.appendOutbox({ eventId: createAudit.eventId, aggregateId: tenantId, aggregateVersion: 1,
        type: 'tenant.created', payload: { tenantId }, occurredAt });
      const workflowAudit = { eventId: this.options.nextId(), aggregateId: workflowId, aggregateVersion: 1,
        actorId: actorSnapshot.subjectId, action: 'tenant.provision.request', requestId: input.requestId, occurredAt };
      await tx.workflowRequests.createOrReplay({
        idempotencyKey: { subjectId: actorSnapshot.subjectId, scope: 'tenant.provision', operation: 'request', key: tenantId },
        inputHash: workflowInputHash, workflow: { id: workflowId, tenantId, type: 'PROVISION', planVersion, initiatorSubjectId: actorSnapshot.subjectId }, audit: workflowAudit,
      });
      await tx.idempotency.completeIdempotency(key, inputHash, claim.ownerToken, tenantId);
      const created = await tx.tenants.get(tenantId);
      if (!created) throw new TenantError('CONFLICT');
      return created;
    });
  }
}

function snapshotCommand(value: unknown): CreateTenantAndProvisionCommand | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !hasExactCommandShape(value)) return null;
    const c = value as Partial<CreateTenantAndProvisionCommand>;
    if (typeof c.parentId !== 'string' && c.parentId !== null) return null;
    if (typeof c.parentId === 'string' && !identifier(c.parentId)) return null;
    if (typeof c.name !== 'string' || !c.name.trim() || c.name.trim().length > 200 ||
      c.isolationMode !== 'SHARED' && c.isolationMode !== 'DEDICATED' ||
      c.id !== undefined && !identifier(c.id) || c.description !== undefined && typeof c.description !== 'string' ||
      c.existingSourceId !== undefined && !identifier(c.existingSourceId) || !identifier(c.idempotencyKey) || !identifier(c.requestId)) return null;
    return Object.freeze({ name: c.name.trim(), parentId: c.parentId, isolationMode: c.isolationMode,
      ...(c.id === undefined ? {} : { id: c.id }), ...(c.description === undefined ? {} : { description: c.description }),
      ...(c.existingSourceId === undefined ? {} : { existingSourceId: c.existingSourceId }),
      idempotencyKey: c.idempotencyKey, requestId: c.requestId });
  } catch { return null; }
}
function hasExactCommandShape(value: object): boolean {
  const allowed = ['name', 'parentId', 'isolationMode', 'id', 'description', 'existingSourceId', 'idempotencyKey', 'requestId'];
  const required = ['name', 'parentId', 'isolationMode', 'idempotencyKey', 'requestId'];
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== 'string' || !allowed.includes(key)) ||
      !required.every(key => keys.includes(key)) ||
      keys.some(key => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return !descriptor || !descriptor.enumerable || !('value' in descriptor);
      })) return false;
  return true;
}
function snapshotActor(value: unknown): TenantContext | null {
  try {
    if (!value || typeof value !== 'object') return null;
    const a = value as Partial<TenantContext>;
    if (!identifier(a.subjectId) || !identifier(a.sessionRef) || !Number.isSafeInteger(a.identityVersion) ||
      Number(a.identityVersion) < 1 || typeof a.verifiedAt !== 'string' || !Number.isFinite(Date.parse(a.verifiedAt)) ||
      (a.selectedTenantId !== null && !identifier(a.selectedTenantId))) return null;
    return Object.freeze({ subjectId: a.subjectId, sessionRef: a.sessionRef, identityVersion: a.identityVersion!,
      verifiedAt: a.verifiedAt, selectedTenantId: a.selectedTenantId });
  } catch { return null; }
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}
