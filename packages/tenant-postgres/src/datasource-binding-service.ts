import { randomUUID } from 'node:crypto';
import type { Clock, IdentityRevalidator } from '@ts-foundation/tenant-core';
import { DatasourceBindingService, TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgDatasourceBindingUnitOfWork } from './datasource-binding-unit-of-work.js';
import { PgUnitOfWork } from './uow.js';

export interface PgDatasourceBindingServiceOptions {
  readonly clock: Clock;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly lockTimeoutMs?: number;
}

/** 固定PostgreSQL绑定facade；不公开repository、SQL或可替换事务回调。 */
export class PgDatasourceBindingService extends DatasourceBindingService {
  constructor(pool: Pool, options: PgDatasourceBindingServiceOptions) {
    if (!pool || typeof pool.connect !== 'function' || !options?.clock || typeof options.clock.now !== 'function' ||
        options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function' ||
        options.lockTimeoutMs !== undefined && (!Number.isSafeInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 1)) {
      throw new TenantError('INVALID_INPUT');
    }
    super(new PgDatasourceBindingUnitOfWork(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs)), randomUUID, options.clock);
  }
}
