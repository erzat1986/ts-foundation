import { randomUUID } from 'node:crypto';
import { TenantRegistry, TenantError } from '@ts-foundation/tenant-core';
import type { Clock, IdentityRevalidator, TenantContext } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgManagementPolicy } from './management-policy.js';
import { PgUnitOfWork } from './uow.js';

export interface PgTenantRegistryServiceOptions {
  readonly clock: Clock;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly lockTimeoutMs?: number;
  readonly maxDepth?: number;
}

/** Fixed PostgreSQL tenant facade; repository and transaction details stay inside this package. */
export class PgTenantRegistryService {
  private readonly service: TenantRegistry;

  constructor(pool: Pool, options: PgTenantRegistryServiceOptions) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function' || !options ||
        typeof options.clock?.now !== 'function' || options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function' ||
        options.maxDepth !== undefined && (!Number.isSafeInteger(options.maxDepth) || options.maxDepth < 1 || options.maxDepth > 64)) {
      throw new TenantError('INVALID_INPUT');
    }
    this.service = new TenantRegistry(
      new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs),
      new PgManagementPolicy(pool, options.identityRevalidator),
      randomUUID,
      options.clock,
      options.maxDepth,
    );
  }

  createTenant(actor: TenantContext, command: Parameters<TenantRegistry['createTenant']>[1]) { return this.service.createTenant(actor, command); }
  getTenant(actor: TenantContext, tenantId: string) { return this.service.getTenant(actor, tenantId); }
  updateTenantMetadata(actor: TenantContext, tenantId: string, command: Parameters<TenantRegistry['updateTenantMetadata']>[2]) {
    return this.service.updateTenantMetadata(actor, tenantId, command);
  }
  listManaged(actor: TenantContext, limit = 20, cursor?: string, filters?: Parameters<TenantRegistry['listManaged']>[3]) {
    return this.service.listManaged(actor, limit, cursor, filters);
  }
  listTreePage(actor: TenantContext, tenantId: string, relation: 'ancestors' | 'descendants' | 'children', includeSelf: boolean, limit = 20, cursor?: string) {
    return this.service.listTreePage(actor, tenantId, relation, includeSelf, limit, cursor);
  }
  rebuildClosure(actor: TenantContext) { return this.service.rebuildClosure(actor); }
}
