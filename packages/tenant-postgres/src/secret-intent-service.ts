import { randomUUID } from 'node:crypto';
import type { Clock, IdentityRevalidator, SecretStoreResolver } from '@ts-foundation/tenant-core';
import { SecretIntentService, TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgSecretIntentUnitOfWork } from './secret-intent-unit-of-work.js';
import { PgUnitOfWork } from './uow.js';

export interface PgSecretIntentServiceOptions { readonly clock:Clock; readonly identityRevalidator?:IdentityRevalidator; readonly lockTimeoutMs?:number; readonly secretStores?:SecretStoreResolver; }
/** 固定PG Secret intent facade；不暴露SQL、repository或任意事务回调。 */
export class PgSecretIntentService extends SecretIntentService {
  constructor(pool:Pool,options:PgSecretIntentServiceOptions){
    if(!pool||typeof pool.connect!=='function'||!options||!options.clock||typeof options.clock.now!=='function'||
      options.identityRevalidator!==undefined&&typeof options.identityRevalidator!=='function'||
      options.lockTimeoutMs!==undefined&&(!Number.isSafeInteger(options.lockTimeoutMs)||options.lockTimeoutMs<1)||
      options.secretStores!==undefined&&typeof options.secretStores.get!=='function')throw new TenantError('INVALID_INPUT');
    super(new PgSecretIntentUnitOfWork(new PgUnitOfWork(pool,options.identityRevalidator,options.lockTimeoutMs)),randomUUID,options.clock,options.secretStores);
  }
}
