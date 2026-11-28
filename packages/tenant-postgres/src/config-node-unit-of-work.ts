import type { ConfigNodeTransactionScope, ConfigNodeUnitOfWork } from '@ts-foundation/tenant-core';
import type { PgUnitOfWork } from './uow.js';

/** 配置service的窄事务视图复用PgUnitOfWork连接与提交/回滚实现。 */
export class PgConfigNodeUnitOfWork implements ConfigNodeUnitOfWork {
  constructor(private readonly uow: PgUnitOfWork) {}
  transaction<T>(work: (scope: ConfigNodeTransactionScope) => Promise<T>): Promise<T> {
    return this.uow.configNodeTransaction(work);
  }
}
