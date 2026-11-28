import { randomUUID } from 'node:crypto';
import type { Clock, IdentityRevalidator } from '@ts-foundation/tenant-core';
import { PlatformRegistryService, TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgRegistryUnitOfWork } from './registry-unit-of-work.js';
import { PgUnitOfWork } from './uow.js';

export interface PgRegistryServiceOptions {
  readonly clock: Clock;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly lockTimeoutMs?: number;
}

/** 固定PostgreSQL平台注册表facade；不暴露SQL、repository或可替换事务回调。 */
export class PgRegistryService extends PlatformRegistryService {
  constructor(pool: Pool, options: PgRegistryServiceOptions) {
    if (!pool || !options?.clock || typeof options.clock.now !== 'function') throw new TenantError('INVALID_INPUT');
    super(new PgRegistryUnitOfWork(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs)), randomUUID, options.clock);
  }
}
