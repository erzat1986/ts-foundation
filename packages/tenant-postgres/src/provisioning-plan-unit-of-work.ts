import type { IdentityRevalidator, ProvisioningPlanTransactionScope, ProvisioningPlanUnitOfWork } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgUnitOfWork } from './uow.js';

export class PgProvisioningPlanUnitOfWork implements ProvisioningPlanUnitOfWork {
  private readonly uow: PgUnitOfWork;
  constructor(pool: Pool, identityRevalidator?: IdentityRevalidator) { this.uow = new PgUnitOfWork(pool, identityRevalidator); }
  transaction<T>(work: (scope: ProvisioningPlanTransactionScope) => Promise<T>): Promise<T> {
    return this.uow.provisioningPlanTransaction(work);
  }
}
