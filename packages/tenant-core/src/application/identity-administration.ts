import type { TenantContext } from '../model/identity.js';
import type { SessionSecurityTarget, SubjectSecurityTarget, SecurityChangeResult } from '../model/security-change.js';
import type { Clock, SecurityChangeCoordinator, TransactionScope, UnitOfWork } from '../ports/index.js';
import { TenantError } from '../model/error.js';
import { managementEvent } from './management-event.js';

/** 使用可信actor与安全屏障执行身份停用和会话撤销。 */
export class SubjectAdministrationService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string, private readonly clock: Clock, private readonly securityChanges: SecurityChangeCoordinator) {}

  async disableSubject(actor: TenantContext, subjectId: string): Promise<SecurityChangeResult<void>> {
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
    return this.securityChanges.resume<SubjectSecurityTarget, void>(actor, intentId, 'SUBJECT',
      (tx, persisted) => this.authorize(tx, actor, persisted),
      async (tx, persisted) => {
        const version = await tx.identities.disableSubject(persisted.targetId, persisted.expectedVersion);
        await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `identity:${persisted.targetId}`, version, 'identity.disable');
      });
  }

  async revokeSession(actor: TenantContext, sessionRef: string): Promise<SecurityChangeResult<void>> {
    if (!sessionRef || sessionRef === actor.sessionRef) throw new TenantError('INVALID_INPUT');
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
