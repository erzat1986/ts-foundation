import { randomUUID } from 'node:crypto';
import { TenantError } from '@ts-foundation/tenant-core';
import type { AdministratorGrant, IdentityRevalidator, TenantContext } from '@ts-foundation/tenant-core';
import { AdministratorService } from '@ts-foundation/tenant-core';
import type { GrantAdministratorCommand, GrantAdministratorRequestOptions } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgUnitOfWork } from './uow.js';

/** 固定PostgreSQL管理员授权门面。 */
export class PgAdministratorService {
  private readonly service: AdministratorService;

  constructor(pool: Pool, options: { readonly identityRevalidator?: IdentityRevalidator; readonly lockTimeoutMs?: number } = {}) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function' || !options ||
        options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function' ||
        options.lockTimeoutMs !== undefined && (!Number.isSafeInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 1)) {
      throw new TenantError('INVALID_INPUT');
    }
    this.service = new AdministratorService(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs),
      randomUUID, { now: () => new Date().toISOString() });
  }

  grantAdministrator(actor: TenantContext, command: GrantAdministratorCommand, options?: GrantAdministratorRequestOptions): Promise<AdministratorGrant> {
    return this.service.grantAdministrator(actor, command, options);
  }

  listTenantAdministrators(actor: TenantContext, tenantId: string, limit = 20, cursor?: string) {
    return this.service.listTenantAdministrators(actor, tenantId, limit, cursor);
  }

  updateAdministrator(actor: TenantContext, id: string, command: Parameters<AdministratorService['updateAdministrator']>[2]) {
    return this.service.updateAdministrator(actor, id, command);
  }

  revokeAdministrator(actor: TenantContext, id: string, options?: Parameters<AdministratorService['revokeAdministrator']>[2]) {
    return this.service.revokeAdministrator(actor, id, options);
  }
}
