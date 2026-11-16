import type { TenantContext } from '../model/identity.js';
import type { AdministratorGrant } from '../model/administration.js';
import type { Clock, UnitOfWork } from '../ports/index.js';
import { TenantError } from '../model/error.js';
import { managementEvent } from './management-event.js';
export type GrantAdministratorCommand = Omit<AdministratorGrant, 'id' | 'state' | 'version'>;
export class AdministratorService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string, private readonly clock: Clock) {}
  async grantAdministrator(actor: TenantContext, command: GrantAdministratorCommand): Promise<AdministratorGrant> {
    if (!command.subjectId || command.subjectId.length > 128 || !['PLATFORM','SUBTREE'].includes(command.scope.type) || (command.scope.type === 'SUBTREE' && (!command.scope.tenantId || command.scope.tenantId.length > 128 || command.scope.tenantId.trim() !== command.scope.tenantId)) || new Set(command.actions).size !== command.actions.length || command.actions.length === 0 || command.actions.some(a => a !== '*' && !/^[a-z][a-z0-9:-]{0,127}$/.test(a)) || (command.isOwner && command.scope.type !== 'PLATFORM')) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree(); await tx.identities.verifyIdentity(actor);
      if (command.scope.type === 'PLATFORM') {
        await tx.management.checkPlatform(actor, 'administrator:grant');
        for (const action of command.actions) await tx.management.checkPlatform(actor, action);
        if (command.isOwner) await tx.management.checkPlatform(actor, 'platform:owner:grant');
      } else {
        await tx.management.checkManagement(actor, command.scope.tenantId, 'administrator:grant');
        for (const action of command.actions) await tx.management.checkManagement(actor, command.scope.tenantId, action);
      }
      const grant: AdministratorGrant = { ...command, id: this.nextId(), state: 'ACTIVE', version: 1 };
      await tx.identities.grantAdministrator(grant);
      await managementEvent(tx, this.nextId, this.clock, actor.subjectId, grant.id, 1, 'administrator.grant');
      return grant;
    });
  }
  async revokeAdministrator(actor: TenantContext, id: string): Promise<void> {
    await this.uow.transaction(async tx => {
      await tx.tenants.lockTree(); await tx.identities.verifyIdentity(actor);
      const grant = await tx.identities.getAdministrator(id);
      if (!grant) throw new TenantError('NOT_FOUND');
      if (grant.scope.type === 'PLATFORM') await tx.management.checkPlatform(actor, 'administrator:revoke');
      else await tx.management.checkManagement(actor, grant.scope.tenantId, 'administrator:revoke');
      if (grant.isOwner) await tx.management.checkPlatform(actor, 'platform:owner:revoke');
      const revoked = await tx.identities.revokeAdministrator(id);
      await managementEvent(tx, this.nextId, this.clock, actor.subjectId, id, revoked.version, 'administrator.revoke');
    });
  }
}
