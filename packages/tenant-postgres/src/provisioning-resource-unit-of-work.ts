import type { ProvisioningResourceTransactionScope, ProvisioningResourceUnitOfWork } from '@ts-foundation/tenant-core';
import type { PgUnitOfWork } from './uow.js';

/** Internal Core-to-PostgreSQL adapter; never exported from the package root. */
export class PgProvisioningResourceUnitOfWork implements ProvisioningResourceUnitOfWork {
  constructor(private readonly uow: PgUnitOfWork) {}
  transaction<T>(work: (scope: ProvisioningResourceTransactionScope) => Promise<T>): Promise<T> {
    return this.uow.provisioningResourceTransaction(work);
  }
}
