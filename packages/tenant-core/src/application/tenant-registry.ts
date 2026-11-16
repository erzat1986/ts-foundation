import { TenantError } from '../model/error.js';
import type { Tenant, IsolationMode } from '../model/tenant.js';
import type { TenantContext } from '../model/identity.js';
import type { AuthorizationPort, Clock, UnitOfWork } from '../ports/index.js';
import { assertCreateUnder } from '../policies/tenant-tree.js';
export interface TenantRegistryAuthorization extends Pick<AuthorizationPort, 'checkManagement'> {
  checkPlatform(actor: TenantContext, action: string): Promise<void>;
}
export interface CreateTenantCommand { readonly name: string; readonly parentId: string | null; readonly isolationMode: IsolationMode; }
export class TenantRegistry {
  constructor(private readonly uow: UnitOfWork, private readonly authorization: TenantRegistryAuthorization, private readonly nextId: () => string, private readonly clock: Clock, private readonly maxDepth = 64) {}
  async createTenant(actor: TenantContext, command: CreateTenantCommand): Promise<Tenant> {
    const name = command.name.trim();
    if (!name || name.length > 200 || !['SHARED', 'DEDICATED'].includes(command.isolationMode)) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      if (command.parentId === null) await this.authorization.checkPlatform(actor, 'tenant:create-root');
      else await this.authorization.checkManagement(actor, command.parentId, 'tenant:create-child');
      const lineage: string[] = [];
      if (command.parentId !== null) {
        const parent = await tx.tenants.get(command.parentId);
        if (!parent) throw new TenantError('NOT_FOUND');
        if (['ARCHIVED', 'PURGING', 'PURGED'].includes(parent.localState)) throw new TenantError('INVALID_PARENT_STATE');
        const ancestors = await tx.tenants.listAncestors(parent.id);
        let expected = parent.parentId;
        for (const ancestor of ancestors) {
          if (ancestor.id !== expected) throw new TenantError('INVALID_TREE');
          expected = ancestor.parentId;
        }
        if (expected !== null) throw new TenantError('INVALID_TREE');
        lineage.push(parent.id, ...ancestors.map(t => t.id));
      }
      const id = this.nextId();
      assertCreateUnder(id, lineage, this.maxDepth);
      const tenant: Tenant = { id, parentId: command.parentId, name, isolationMode: command.isolationMode, localState: 'INACTIVE', provisioningState: 'PENDING', version: 1 };
      await tx.tenants.insert(tenant);
      await tx.tenants.insertClosure(id, command.parentId, lineage);
      const eventId = this.nextId();
      const occurredAt = this.clock.now();
      await tx.appendAudit({ eventId, aggregateId: id, aggregateVersion: 1, actorId: actor.subjectId, action: 'tenant.create', requestId: eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId: id, aggregateVersion: 1, type: 'tenant.created', payload: { tenantId: id }, occurredAt });
      return tenant;
    });
  }
  async getTenant(actor: TenantContext, id: string): Promise<Tenant> {
    await this.authorization.checkManagement(actor, id, 'tenant:read');
    return this.uow.transaction(async tx => { const tenant = await tx.tenants.get(id); if (!tenant) throw new TenantError('NOT_FOUND'); return tenant; });
  }
  async listTree(actor: TenantContext, id: string, relation: 'ancestors' | 'descendants' | 'children', includeSelf: boolean): Promise<readonly Tenant[]> {
    await this.authorization.checkManagement(actor, id, 'tenant:read-tree');
    return this.uow.transaction(async tx => {
      if (!await tx.tenants.get(id)) throw new TenantError('NOT_FOUND');
      return tx.tenants.listTree(id, relation, includeSelf);
    });
  }
  async rebuildClosure(actor: TenantContext): Promise<void> {
    await this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await this.authorization.checkPlatform(actor, 'tenant:rebuild-closure');
      const version = await tx.tenants.rebuildClosure(this.maxDepth);
      const eventId = this.nextId();
      const occurredAt = this.clock.now();
      await tx.appendAudit({ eventId, aggregateId: 'tenant-registry', aggregateVersion: version, actorId: actor.subjectId, action: 'tenant.rebuild-closure', requestId: eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId: 'tenant-registry', aggregateVersion: version, type: 'tenant.closure-rebuilt', payload: { treeVersion: version }, occurredAt });
    });
  }
}
