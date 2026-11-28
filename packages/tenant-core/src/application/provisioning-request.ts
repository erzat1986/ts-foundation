import { TenantError } from '../model/error.js';
import type { TenantProvisioningRequestCommand, TenantProvisioningRequestResult } from '../model/provisioning-request.js';
import type { TenantContext } from '../model/identity.js';
import type { Clock } from '../ports/index.js';
import type { ProvisioningRequestHasher, ProvisioningRequestUnitOfWork } from '../ports/provisioning-request.js';

const IDEMPOTENCY_SCOPE = 'tenant.provision';
const IDEMPOTENCY_OPERATION = 'request';
const MANAGEMENT_ACTION = 'tenant:provision';
const WORKFLOW_TYPE = 'PROVISION' as const;
const MAX_IDENTIFIER_LENGTH = 200;

export interface TenantProvisioningRequestServiceOptions {
  readonly uow: ProvisioningRequestUnitOfWork;
  readonly hasher: ProvisioningRequestHasher;
  readonly clock: Clock;
  readonly nextId: () => string;
}

export class TenantProvisioningRequestService {
  constructor(private readonly options: TenantProvisioningRequestServiceOptions) {}

  async request(actor: TenantContext, command: TenantProvisioningRequestCommand): Promise<TenantProvisioningRequestResult> {
    // 在任何异步边界前快照，确保授权、幂等指纹和写入使用同一身份与命令。
    const actorSnapshot = snapshotActor(actor);
    if (!actorSnapshot) throw new TenantError('INVALID_INPUT');
    const commandSnapshot = {
      tenantId: command?.tenantId,
      idempotencyKey: command?.idempotencyKey,
      requestId: command?.requestId,
      planVersion: command?.planVersion,
    };
    if (!isValidCommand(commandSnapshot)) throw new TenantError('INVALID_INPUT');
    const canonicalInput = `tenant-provision-request:v2\n${JSON.stringify({ tenantId: commandSnapshot.tenantId, type: WORKFLOW_TYPE, planVersion: commandSnapshot.planVersion })}`;
    const inputHash = await this.options.hasher.hash(canonicalInput);
    const workflowId = this.options.nextId();
    const eventId = this.options.nextId();
    const occurredAt = this.options.clock.now();

    return this.options.uow.transaction(async tx => {
      // 重放也必须在当前事务内重新核验身份和租户权限。
      await tx.management.checkManagement(actorSnapshot, commandSnapshot.tenantId, MANAGEMENT_ACTION);
      const outcome = await tx.workflowRequests.createOrReplay({
        idempotencyKey: {
          subjectId: actorSnapshot.subjectId,
          scope: IDEMPOTENCY_SCOPE,
          operation: IDEMPOTENCY_OPERATION,
          key: commandSnapshot.idempotencyKey,
        },
        inputHash,
        workflow: { id: workflowId, tenantId: commandSnapshot.tenantId, type: WORKFLOW_TYPE, planVersion: commandSnapshot.planVersion, initiatorSubjectId: actorSnapshot.subjectId },
        audit: {
          eventId,
          aggregateId: workflowId,
          aggregateVersion: 1,
          actorId: actorSnapshot.subjectId,
          action: 'tenant.provision.request',
          requestId: commandSnapshot.requestId,
          occurredAt,
        },
      });
      return {
        workflowId: outcome.workflowId,
        tenantId: commandSnapshot.tenantId,
        type: WORKFLOW_TYPE,
        planVersion: commandSnapshot.planVersion,
        initiatorSubjectId: actorSnapshot.subjectId,
        status: outcome.status,
      };
    });
  }
}

function isValidCommand(value: unknown): value is TenantProvisioningRequestCommand {
  if (!value || typeof value !== 'object') return false;
  const command = value as Partial<TenantProvisioningRequestCommand>;
  return isIdentifier(command.tenantId, MAX_IDENTIFIER_LENGTH)
    && isIdentifier(command.idempotencyKey, MAX_IDENTIFIER_LENGTH)
    && isIdentifier(command.requestId, MAX_IDENTIFIER_LENGTH)
    && Number.isSafeInteger(command.planVersion) && Number(command.planVersion) >= 1;
}

function isIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim() === value;
}

function snapshotActor(value: unknown): TenantContext | null {
  try {
    if (!value || typeof value !== 'object') return null;
    const actor = value as Partial<TenantContext>;
    if (!isOpaqueSubject(actor.subjectId, MAX_IDENTIFIER_LENGTH) || !isIdentifier(actor.sessionRef, MAX_IDENTIFIER_LENGTH)
      || actor.selectedTenantId !== null && !isIdentifier(actor.selectedTenantId, MAX_IDENTIFIER_LENGTH) || typeof actor.identityVersion !== 'number'
      || !Number.isSafeInteger(actor.identityVersion) || actor.identityVersion < 1
      || typeof actor.verifiedAt !== 'string' || !Number.isFinite(Date.parse(actor.verifiedAt))) return null;
    return Object.freeze({ subjectId: actor.subjectId, sessionRef: actor.sessionRef,
      identityVersion: actor.identityVersion, verifiedAt: actor.verifiedAt, selectedTenantId: actor.selectedTenantId });
  } catch { return null; }
}

// Identity-provider subject IDs are opaque, case-sensitive values. Preserve
// surrounding whitespace rather than silently rewriting an authenticated ID.
function isOpaqueSubject(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim().length > 0;
}
