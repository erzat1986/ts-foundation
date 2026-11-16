import type { AccessGrant } from '../model/access-grant.js';
import { TenantError } from '../model/error.js';
import type { TenantContext } from '../model/identity.js';
import type { Clock, GrantAuthorityPolicy, UnitOfWork } from '../ports/index.js';
import { assertGrantAuthority } from '../policies/authorization.js';
import { managementEvent } from './management-event.js';

export interface IssueBusinessGrantCommand {
  readonly subjectId: string;
  readonly targetTenantId: string;
  readonly resource: string;
  readonly actions: readonly string[];
  readonly includeDescendants?: boolean;
  readonly expiresAt?: string;
}

export class BusinessGrantIssuanceService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string,
    private readonly clock: Clock, private readonly policy: GrantAuthorityPolicy) {}

  async issueGrant(actor: TenantContext, command: IssueBusinessGrantCommand): Promise<AccessGrant> {
    if (!command || typeof command.subjectId !== 'string' || !command.subjectId || command.subjectId.length > 128 || command.subjectId.trim() !== command.subjectId ||
      typeof command.targetTenantId !== 'string' || !command.targetTenantId || command.targetTenantId.length > 128 || command.targetTenantId.trim() !== command.targetTenantId ||
      typeof command.resource !== 'string' || !command.resource || !Array.isArray(command.actions) || !command.actions.every(action => typeof action === 'string') ||
      (command.includeDescendants !== undefined && typeof command.includeDescendants !== 'boolean') ||
      (command.expiresAt !== undefined && typeof command.expiresAt !== 'string')) throw new TenantError('INVALID_INPUT');

    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actor);
      const now = this.clock.now();
      const authority = await this.policy.grantAuthority(actor, {
        targetTenantId: command.targetTenantId, resource: command.resource, actions: command.actions,
      });
      const grant: AccessGrant = {
        id: this.nextId(), subjectId: command.subjectId, targetTenantId: command.targetTenantId,
        resource: command.resource, actions: [...command.actions], includeDescendants: command.includeDescendants ?? false,
        validFrom: now, expiresAt: command.expiresAt ?? authority.maxExpiresAt, state: 'ACTIVE', version: 1,
      };
      assertGrantAuthority(actor.subjectId, grant, authority, Date.parse(now));
      await tx.businessGrants.insertAccessGrant(grant, actor.subjectId);
      await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `grant:${grant.id}`, grant.version, 'business-grant.issue');
      return grant;
    });
  }
}
