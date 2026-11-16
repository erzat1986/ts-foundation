import type { TenantContext } from '../model/identity.js';
import type { SubjectSecurityTarget, SecurityChangeResult } from '../model/security-change.js';
import type { Clock, SecurityChangeCoordinator, TransactionScope, UnitOfWork } from '../ports/index.js';
import { managementEvent } from './management-event.js';

/** 通过平台管理权与安全屏障停用身份，不提供无操作者的写入口。 */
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

  private async authorize(tx: TransactionScope, actor: TenantContext, target: SubjectSecurityTarget): Promise<void> {
    await tx.tenants.lockTree();
    await tx.identities.verifyIdentity(actor);
    await tx.management.checkPlatform(actor, 'identity:disable');
    await tx.identities.assertCanDisableSubject(target.targetId);
  }
}
