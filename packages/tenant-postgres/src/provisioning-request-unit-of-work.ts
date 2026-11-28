import type { Pool } from 'pg';
import type { IdentityRevalidator, ProvisioningRequestTransactionScope, ProvisioningRequestUnitOfWork } from '@ts-foundation/tenant-core';
import { PgUnitOfWork } from './uow.js';

/** 开通请求使用独立Core事务端口，授权和请求持久化共享同一个PG事务。 */
export class PgProvisioningRequestUnitOfWork implements ProvisioningRequestUnitOfWork {
  private readonly uow: PgUnitOfWork;
  constructor(pool: Pool, identityRevalidator?: IdentityRevalidator) { this.uow = new PgUnitOfWork(pool, identityRevalidator); }
  transaction<T>(work: (scope: ProvisioningRequestTransactionScope) => Promise<T>): Promise<T> {
    return this.uow.provisioningRequestTransaction(work);
  }
}
