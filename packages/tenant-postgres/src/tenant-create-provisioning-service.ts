import { createHash, randomUUID } from 'node:crypto';
import { TenantCreateProvisioningService, TenantError } from '@ts-foundation/tenant-core';
import type { Clock, IdentityRevalidator, TenantContext, TenantCreateProvisioningPlanFactory } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgUnitOfWork } from './uow.js';

export interface PgTenantCreateProvisioningOptions {
  readonly clock: Clock;
  readonly planFactory: TenantCreateProvisioningPlanFactory;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly lockTimeoutMs?: number;
  readonly maxDepth?: number;
}

/** Host selects an opaque, non-secret initial plan; persistence stays behind the fixed PG facade. */
export class PgTenantCreateProvisioningService {
  private readonly service: TenantCreateProvisioningService;
  constructor(pool: Pool, options: PgTenantCreateProvisioningOptions) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function' || !options ||
        typeof options.clock?.now !== 'function' || typeof options.planFactory !== 'function' ||
        options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function' ||
        options.maxDepth !== undefined && (!Number.isSafeInteger(options.maxDepth) || options.maxDepth < 1 || options.maxDepth > 64)) {
      throw new TenantError('INVALID_INPUT');
    }
    const uow = new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs);
    this.service = new TenantCreateProvisioningService({
      uow: { transaction: work => uow.tenantCreateProvisioningTransaction(work) },
      planFactory: options.planFactory,
      hasher: { async hash(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); } },
      clock: options.clock, nextId: () => randomUUID(), ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
    });
  }
  create(actor: TenantContext, command: Parameters<TenantCreateProvisioningService['create']>[1]) {
    return this.service.create(actor, command);
  }
}
