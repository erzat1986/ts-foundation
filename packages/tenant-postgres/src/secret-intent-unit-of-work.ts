import type { SecretIntentTransactionScope, SecretIntentUnitOfWork } from '@ts-foundation/tenant-core';
import type { PgUnitOfWork } from './uow.js';

/** Secret intent使用独立事务入口；不向调用方暴露SQL或任意事务回调。 */
export class PgSecretIntentUnitOfWork implements SecretIntentUnitOfWork {
  constructor(private readonly uow:PgUnitOfWork){}
  transaction<T>(work:(scope:SecretIntentTransactionScope)=>Promise<T>):Promise<T>{return this.uow.secretIntentTransaction(work);}
}
