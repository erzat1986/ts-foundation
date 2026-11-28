import { randomUUID } from 'node:crypto';
import type { AddMemberRequestOptions, Clock, IdentityRevalidator, Membership, MembershipPage, PatchMemberCommand, RemoveMemberRequestOptions, SecurityChangeResult, TenantContext, UnitOfWork, VerifiedIdentity } from '@ts-foundation/tenant-core';
import { MembershipService } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgUnitOfWork } from './uow.js';
import { PgSecurityChangeCoordinator } from './security-change-coordinator.js';

export class PgMembershipService {
  private readonly service: MembershipService;

  constructor(pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    const unitOfWork: UnitOfWork = new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs);
    const securityChanges = new PgSecurityChangeCoordinator(pool, options);
    const clock: Clock = { now: () => new Date().toISOString() };
    this.service = new MembershipService(unitOfWork, randomUUID, clock, securityChanges);
  }

  addMember(actor: TenantContext, tenantId: string, subjectId: string, options?: AddMemberRequestOptions): Promise<Membership> {
    return this.service.addMember(actor, tenantId, subjectId, options);
  }

  listTenantMembers(actor: TenantContext, tenantId: string, limit = 20, cursor?: string): Promise<MembershipPage> {
    return this.service.listTenantMembers(actor, tenantId, limit, cursor);
  }

  removeMember(actor: TenantContext, tenantId: string, subjectId: string, options?: RemoveMemberRequestOptions): Promise<SecurityChangeResult<Membership>> {
    return this.service.removeMember(actor, tenantId, subjectId, options);
  }

  patchMember(actor: TenantContext, tenantId: string, sourceSubjectId: string, command: PatchMemberCommand): Promise<SecurityChangeResult<Membership>> {
    return this.service.patchMember(actor,tenantId,sourceSubjectId,command);
  }

  resumeRemoveMember(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<Membership>> {
    return this.service.resumeRemoveMember(actor, intentId);
  }

  resumePatchMember(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<Membership>> {
    return this.service.resumePatchMember(actor,intentId);
  }

  listOwnMemberships(identity: VerifiedIdentity): Promise<readonly Membership[]> {
    return this.service.listOwnMemberships(identity);
  }
}
