import { randomUUID } from 'node:crypto';
import type { Clock } from '@ts-foundation/tenant-core';
import { ThirdMappingService } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgThirdMappingUnitOfWork } from './third-mapping-unit-of-work.js';
import { PgUnitOfWork } from './uow.js';

export interface PgThirdMappingServiceOptions {
  readonly clock: Clock;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly lockTimeoutMs?: number;
}

/** 固定PostgreSQL映射facade；不公开repository、SQL或可替换事务回调。 */
export class PgThirdMappingService extends ThirdMappingService {
  constructor(pool: Pool, options: PgThirdMappingServiceOptions) {
    if (!pool || typeof pool.connect !== 'function' || !options || !options.clock || typeof options.clock.now !== 'function' ||
        options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function' ||
        options.lockTimeoutMs !== undefined && (!Number.isSafeInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 1)) {
      throw new TenantError('INVALID_INPUT');
    }
    super(new PgThirdMappingUnitOfWork(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs)), randomUUID, options.clock);
  }
}
