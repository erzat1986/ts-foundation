import type { TenantContext } from '../model/identity.js';
import { snapshotActorContext } from './actor-context.js';
import type { SessionSecurityTarget, SubjectSecurityTarget, SecurityChangeResult } from '../model/security-change.js';
import type { Clock, SecurityChangeCoordinator, TransactionScope, UnitOfWork } from '../ports/index.js';
import { TenantError } from '../model/error.js';
import { managementEvent } from './management-event.js';

/** 使用可信actor与安全屏障执行身份停用和会话撤销。 */
export class SubjectAdministrationService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string, private readonly clock: Clock, private readonly securityChanges: SecurityChangeCoordinator) {}

  async disableSubject(actor: TenantContext, subjectId: string): Promise<SecurityChangeResult<void>> {
    actor = snapshotActorContext(actor);
    validateIdentityId(subjectId);
    const expectedVersion = await this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actor);
      await tx.management.checkPlatform(actor, 'identity:disable');
      const version = await tx.identities.getEnabledSubjectVersion(subjectId);
      await tx.identities.assertCanDisableSubject(subjectId);
      return version;
    });
    const target: SubjectSecurityTarget = { kind: 'SUBJECT', targetId: subjectId, expectedVersion };
    return this.securityChanges.run<SubjectSecurityTarget, void>(actor, target,
      (tx, persisted) => this.authorize(tx, actor, persisted),
      async (tx, persisted) => {
        const version = await tx.identities.disableSubject(persisted.targetId, persisted.expectedVersion);
        await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `identity:${persisted.targetId}`, version, 'identity.disable');
      });
  }

  async resumeDisableSubject(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<void>> {
    actor = snapshotActorContext(actor);
    return this.securityChanges.resume<SubjectSecurityTarget, void>(actor, intentId, 'SUBJECT',
      (tx, persisted) => this.authorize(tx, actor, persisted),
      async (tx, persisted) => {
        const version = await tx.identities.disableSubject(persisted.targetId, persisted.expectedVersion);
        await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `identity:${persisted.targetId}`, version, 'identity.disable');
      });
  }

  async revokeSession(actor: TenantContext, sessionRef: string): Promise<SecurityChangeResult<void>> {
    actor = snapshotActorContext(actor);
    validateTenantContext(actor);
    validateIdentityId(sessionRef);
    if (sessionRef === actor.sessionRef) throw new TenantError('INVALID_INPUT');
    const expectedVersion = await this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actor);
      return tx.identities.getOwnedSessionVersion(actor.subjectId, sessionRef);
    });
    const target: SessionSecurityTarget = { kind: 'SESSION', targetId: sessionRef, expectedVersion };
    return this.securityChanges.run<SessionSecurityTarget, void>(actor, target,
      (tx, persisted) => this.authorizeSessionRevocation(tx, actor, persisted),
      (tx, persisted) => this.applySessionRevocation(tx, actor, persisted));
  }

  async resumeRevokeSession(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<void>> {
    actor = snapshotActorContext(actor);
    return this.securityChanges.resume<SessionSecurityTarget, void>(actor, intentId, 'SESSION',
      (tx, persisted) => this.authorizeSessionRevocation(tx, actor, persisted),
      (tx, persisted) => this.applySessionRevocation(tx, actor, persisted));
  }

  private async applySessionRevocation(tx: TransactionScope, actor: TenantContext, target: SessionSecurityTarget): Promise<void> {
    const version = await tx.identities.revokeSession(actor.subjectId, target.targetId, target.expectedVersion);
    await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `session:${target.targetId}`, version, 'identity.session.revoke');
  }

  private async authorizeSessionRevocation(tx: TransactionScope, actor: TenantContext, target: SessionSecurityTarget): Promise<void> {
    await tx.identities.verifyIdentity(actor);
    if (target.targetId === actor.sessionRef) throw new TenantError('INVALID_INPUT');
  }

  private async authorize(tx: TransactionScope, actor: TenantContext, target: SubjectSecurityTarget): Promise<void> {
    await tx.tenants.lockTree();
    await tx.identities.verifyIdentity(actor);
    await tx.management.checkPlatform(actor, 'identity:disable');
    await tx.identities.assertCanDisableSubject(target.targetId);
  }
}

function validateTenantContext(value: unknown): asserts value is TenantContext {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const actor = value as Partial<TenantContext>;
    if (!isIdentityId(actor.subjectId) || !isIdentityId(actor.sessionRef) ||
        !Number.isSafeInteger(actor.identityVersion) || actor.identityVersion! < 1 ||
        typeof actor.verifiedAt !== 'string' || !Number.isFinite(Date.parse(actor.verifiedAt)) ||
        (actor.selectedTenantId !== null && !isIdentityId(actor.selectedTenantId))) throw new Error();
  } catch {
    throw new TenantError('INVALID_INPUT');
  }
}

function validateIdentityId(value: unknown): asserts value is string {
  if (!isIdentityId(value)) throw new TenantError('INVALID_INPUT');
}

function isIdentityId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}
