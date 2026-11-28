import type { VerifiedIdentity } from '../model/identity.js';
import type { Clock, UnitOfWork } from '../ports/index.js';
import type { Tenant } from '../model/tenant.js';
import { TenantError } from '../model/error.js';
import { managementEvent } from './management-event.js';
import { snapshotVerifiedIdentity } from './verified-identity.js';
export class BootstrapService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string, private readonly clock: Clock) {}
  async bootstrapOnce(identity: VerifiedIdentity, rootName: string): Promise<Tenant> {
    if (typeof rootName !== 'string') throw new TenantError('INVALID_INPUT');
    const name = rootName.trim();
    if (!name || name.length > 200) throw new TenantError('INVALID_INPUT');
    identity = snapshotVerifiedIdentity(identity);
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(identity);
      await tx.identities.claimBootstrap(identity.subjectId);
      const tenant: Tenant = { id: this.nextId(), parentId: null, name, localState: 'INACTIVE', provisioningState: 'PENDING', isolationMode: 'SHARED', version: 1 };
      await tx.tenants.insert(tenant); await tx.tenants.insertClosure(tenant.id, null, []);
      await tx.identities.grantAdministrator({ id: this.nextId(), subjectId: identity.subjectId, scope: { type: 'PLATFORM' }, actions: ['*'], isOwner: true, state: 'ACTIVE', version: 1 });
      await managementEvent(tx, this.nextId, this.clock, identity.subjectId, tenant.id, 1, 'platform.bootstrap');
      return tenant;
    });
  }
}
