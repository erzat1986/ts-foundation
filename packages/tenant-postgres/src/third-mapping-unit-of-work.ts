import type { ThirdMappingTransactionScope, ThirdMappingUnitOfWork } from '@ts-foundation/tenant-core';
import type { PgUnitOfWork } from './uow.js';

/** 映射读写使用可重复读快照，避免租户迁移期间分两次查询拼出混合lineage。 */
export class PgThirdMappingUnitOfWork implements ThirdMappingUnitOfWork {
  constructor(private readonly uow: PgUnitOfWork) {}
  transaction<T>(work: (scope: ThirdMappingTransactionScope) => Promise<T>): Promise<T> {
    return this.uow.thirdMappingTransaction(work);
  }
}
