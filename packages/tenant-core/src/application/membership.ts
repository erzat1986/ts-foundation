import type { VerifiedIdentity, TenantContext } from '../model/identity.js';
import type { ManagementPolicy, Membership } from '../model/administration.js';
import type { Clock, UnitOfWork } from '../ports/index.js';
import { managementEvent } from './management-event.js';
export class MembershipService {
  constructor(private readonly uow: UnitOfWork, private readonly policy: ManagementPolicy, private readonly nextId: () => string, private readonly clock: Clock) {}
  async addMember(actor: TenantContext, tenantId: string, subjectId: string): Promise<Membership> {
    return this.mutate(actor, tenantId, subjectId, true);
  }
  async removeMember(actor: TenantContext, tenantId: string, subjectId: string): Promise<Membership> {
    return this.mutate(actor, tenantId, subjectId, false);
  }
  private async mutate(actor: TenantContext, tenantId: string, subjectId: string, adding: boolean): Promise<Membership> {
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actor);
      await this.policy.checkManagement(actor, tenantId, 'member:manage');
      const member = adding ? await tx.identities.addMember(tenantId, subjectId) : await tx.identities.removeMember(tenantId, subjectId);
      await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `membership:${tenantId}:${subjectId}`, member.version, adding ? 'member.add' : 'member.remove');
      return member;
    });
  }
  async listOwnMemberships(identity: VerifiedIdentity): Promise<readonly Membership[]> {
    return this.uow.transaction(async tx => { await tx.identities.verifyIdentity(identity); return tx.identities.listMemberships(identity.subjectId); });
  }
}
