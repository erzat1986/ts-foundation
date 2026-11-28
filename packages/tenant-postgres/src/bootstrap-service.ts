import { randomUUID } from 'node:crypto';
import { BootstrapService, TenantError } from '@ts-foundation/tenant-core';
import type { Clock, IdentityRevalidator, Tenant, VerifiedIdentity } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgUnitOfWork } from './uow.js';

export interface PgTenantBootstrapOptions {
  readonly clock?: Clock;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly lockTimeoutMs?: number;
  readonly nextId?: () => string;
}

/** Fixed one-time host bootstrap facade; the caller must supply an identity verified by its host. */
export class PgTenantBootstrapService {
  private readonly service: BootstrapService;

  constructor(pool: Pool, options: PgTenantBootstrapOptions = {}) {
    if (!pool || typeof pool.connect !== 'function' || !options ||
        options.clock !== undefined && (!options.clock || typeof options.clock !== 'object' || typeof options.clock.now !== 'function') ||
        options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function' ||
        options.lockTimeoutMs !== undefined && (!Number.isSafeInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 1) ||
        options.nextId !== undefined && typeof options.nextId !== 'function') throw new TenantError('INVALID_INPUT');
    this.service = new BootstrapService(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs),
      options.nextId ?? randomUUID, options.clock ?? { now: () => new Date().toISOString() });
  }

  bootstrapOnce(identity: VerifiedIdentity, rootName: string): Promise<Tenant> {
    return this.service.bootstrapOnce(identity, rootName);
  }
}
