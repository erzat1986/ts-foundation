import type { VerifiedIdentity, TenantContext } from '../model/identity.js';
import type { Membership } from '../model/administration.js';
import type { Clock, SecurityChangeCoordinator, TransactionScope, UnitOfWork } from '../ports/index.js';
import type { MembershipSecurityTarget, SecurityChangeResult } from '../model/security-change.js';
import { TenantError } from '../model/error.js';
import { managementEvent } from './management-event.js';
export class MembershipService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string, private readonly clock: Clock, private readonly securityChanges: SecurityChangeCoordinator) {}
  async addMember(actor: TenantContext, tenantId: string, subjectId: string): Promise<Membership> {
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actor);
      await tx.management.checkManagement(actor, tenantId, 'member:manage');
      await tx.identities.assertMembershipNotPending(tenantId, subjectId);
      const member = await tx.identities.addMember(tenantId, subjectId);
      await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `membership:${tenantId}:${subjectId}`, member.version, 'member.add');
      return member;
    });
  }
  async removeMember(actor: TenantContext, tenantId: string, subjectId: string): Promise<SecurityChangeResult<Membership>> {
    const member = await this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actor);
      await tx.management.checkManagement(actor, tenantId, 'member:manage');
      return (await tx.identities.listMemberships(subjectId)).find(row => row.tenantId === tenantId);
    });
    if (!member) throw new TenantError('NOT_FOUND');
    const target: MembershipSecurityTarget = { kind: 'MEMBERSHIP', targetId: tenantId, subjectId, expectedVersion: member.version };
    return this.securityChanges.run<MembershipSecurityTarget, Membership>(actor, target,
      (tx, intent) => this.authorizeRemoval(tx, actor, intent),
      async (tx, intent) => {
        const removed = await tx.identities.removeMember(intent.targetId, intent.subjectId, intent.expectedVersion);
        await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `membership:${intent.targetId}:${intent.subjectId}`, removed.version, 'member.remove');
        return removed;
      });
  }
  async resumeRemoveMember(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<Membership>> {
    return this.securityChanges.resume<MembershipSecurityTarget, Membership>(actor, intentId, 'MEMBERSHIP',
      (tx, intent) => this.authorizeRemoval(tx, actor, intent),
      async (tx, intent) => {
        const removed = await tx.identities.removeMember(intent.targetId, intent.subjectId, intent.expectedVersion);
        await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `membership:${intent.targetId}:${intent.subjectId}`, removed.version, 'member.remove');
        return removed;
      });
  }
  private async authorizeRemoval(tx: TransactionScope, actor: TenantContext, target: MembershipSecurityTarget): Promise<void> {
    await tx.tenants.lockTree();
    await tx.identities.verifyIdentity(actor);
    await tx.management.checkManagement(actor, target.targetId, 'member:manage');
  }
  async listOwnMemberships(identity: VerifiedIdentity): Promise<readonly Membership[]> {
    return this.uow.transaction(async tx => { await tx.identities.verifyIdentity(identity); return tx.identities.listMemberships(identity.subjectId); });
  }
}
