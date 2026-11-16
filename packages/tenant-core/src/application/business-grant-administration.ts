import type { AccessGrant } from '../model/access-grant.js';
import type { GrantSecurityTarget, SecurityChangeResult } from '../model/security-change.js';
import type { Clock, SecurityChangeCoordinator, TransactionScope, UnitOfWork } from '../ports/index.js';
import type { TenantContext } from '../model/identity.js';
import { TenantError } from '../model/error.js';
import { managementEvent } from './management-event.js';

export class BusinessGrantAdministrationService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string,
    private readonly clock: Clock, private readonly securityChanges: SecurityChangeCoordinator) {}

  async revokeGrant(actor: TenantContext, grantId: string): Promise<SecurityChangeResult<AccessGrant>> {
    const grant = await this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actor);
      const current = await tx.businessGrants.getAccessGrant(grantId);
      if (!current) throw new TenantError('NOT_FOUND');
      await tx.management.checkManagement(actor, current.targetTenantId, 'grant:revoke');
      if (current.state !== 'ACTIVE') throw new TenantError('VERSION_CONFLICT');
      return current;
    });
    const target: GrantSecurityTarget = { kind: 'GRANT', targetId: grant.id, expectedVersion: grant.version };
    return this.securityChanges.run(actor, target,
      (tx, persisted) => this.authorize(tx, actor, persisted),
      (tx, persisted) => this.mutate(tx, actor, persisted));
  }

  resumeRevokeGrant(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<AccessGrant>> {
    return this.securityChanges.resume<GrantSecurityTarget, AccessGrant>(actor, intentId, 'GRANT',
      (tx, target) => this.authorize(tx, actor, target),
      (tx, target) => this.mutate(tx, actor, target));
  }

  private async authorize(tx: TransactionScope, actor: TenantContext, target: GrantSecurityTarget): Promise<void> {
    await tx.tenants.lockTree();
    await tx.identities.verifyIdentity(actor);
    const grant = await tx.businessGrants.getAccessGrant(target.targetId);
    if (!grant) throw new TenantError('NOT_FOUND');
    // 已完成撤权的intent允许原actor幂等重放；待处理/活动grant仍需当前精确撤权权限。
    if (grant.state === 'ACTIVE') await tx.management.checkManagement(actor, grant.targetTenantId, 'grant:revoke');
  }

  private async mutate(tx: TransactionScope, actor: TenantContext, target: GrantSecurityTarget): Promise<AccessGrant> {
    const revoked = await tx.businessGrants.revokeAccessGrant(target.targetId, target.expectedVersion);
    await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `grant:${target.targetId}`, revoked.version, 'business-grant.revoke');
    return revoked;
  }
}
