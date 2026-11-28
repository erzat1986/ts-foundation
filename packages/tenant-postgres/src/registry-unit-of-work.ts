import type { RegistryTransactionScope, RegistryUnitOfWork } from '@ts-foundation/tenant-core';
import type { PgUnitOfWork } from './uow.js';

/** 注册树事务只暴露管理、节点存储和事务内事件写入。 */
export class PgRegistryUnitOfWork implements RegistryUnitOfWork {
  constructor(private readonly uow: PgUnitOfWork) {}
  transaction<T>(work: (scope: RegistryTransactionScope) => Promise<T>): Promise<T> {
    return this.uow.registryTransaction(work);
  }
}
