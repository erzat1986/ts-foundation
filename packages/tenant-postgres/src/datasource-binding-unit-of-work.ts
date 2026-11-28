import type { DatasourceBindingTransactionScope, DatasourceBindingUnitOfWork } from '@ts-foundation/tenant-core';
import type { PgUnitOfWork } from './uow.js';

/** 绑定写入沿用PgUnitOfWork事务边界，并与注册树修改采用同一锁序。 */
export class PgDatasourceBindingUnitOfWork implements DatasourceBindingUnitOfWork {
  constructor(private readonly uow: PgUnitOfWork) {}
  transaction<T>(work: (scope: DatasourceBindingTransactionScope) => Promise<T>): Promise<T> {
    return this.uow.datasourceBindingTransaction(work);
  }
}
