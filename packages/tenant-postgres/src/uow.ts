import { TenantError } from '@ts-foundation/tenant-core';
import type { ConfigNodeTransactionScope, DatasourceBindingTransactionScope, IdentityRevalidator, ProvisioningPlanTransactionScope, ProvisioningRequestTransactionScope, ProvisioningResourceTransactionScope, RegistryTransactionScope, SecretIntentTransactionScope, TenantCreateProvisioningScope, TenantLifecycleTransactionScope, ThirdMappingTransactionScope, TransactionScope, UnitOfWork } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { createConfigNodeTransactionScope, createDatasourceBindingTransactionScope, createProvisioningPlanTransactionScope, createProvisioningRequestTransactionScope, createProvisioningResourceTransactionScope, createRegistryTransactionScope, createSecretIntentTransactionScope, createTenantCreateProvisioningTransactionScope, createTenantLifecycleTransactionScope, createThirdMappingTransactionScope, createTransactionScope } from './transaction-scope.js';
import type { TransactionQuery } from './tenant-repository.js';
import { TREE_LOCK } from './tree-lock.js';
export class PgUnitOfWork implements UnitOfWork {
  constructor(private readonly pool: Pool, private readonly identityRevalidator?: IdentityRevalidator,
    private readonly lockTimeoutMs?: number) {
    if (lockTimeoutMs !== undefined && (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1)) throw new TenantError('INVALID_INPUT');
  }
  async transaction<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createTransactionScope(query, this.identityRevalidator));
  }
  async configNodeTransaction<T>(work: (scope: ConfigNodeTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, createConfigNodeTransactionScope, 'BEGIN', async query => {
      // 配置变更与树移动共享锁序，保证移动计划中的有效配置来源快照可被执行时复算。
      await query('SELECT pg_advisory_xact_lock_shared($1,$2)', [...TREE_LOCK]);
      // 让触发器识别服务已先按scope加锁，保持scope→node锁顺序。
      await query("SELECT set_config('foundation.config_service_write','on',true)");
    });
  }
  async thirdMappingTransaction<T>(work: (scope: ThirdMappingTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createThirdMappingTransactionScope(query, this.identityRevalidator), 'BEGIN ISOLATION LEVEL REPEATABLE READ');
  }
  async registryTransaction<T>(work: (scope: RegistryTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createRegistryTransactionScope(query, this.identityRevalidator));
  }
  async secretIntentTransaction<T>(work: (scope: SecretIntentTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createSecretIntentTransactionScope(query, this.identityRevalidator));
  }
  async datasourceBindingTransaction<T>(work: (scope: DatasourceBindingTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createDatasourceBindingTransactionScope(query, this.identityRevalidator));
  }
  async provisioningRequestTransaction<T>(work: (scope: ProvisioningRequestTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createProvisioningRequestTransactionScope(query, this.identityRevalidator), 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  async provisioningPlanTransaction<T>(work: (scope: ProvisioningPlanTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createProvisioningPlanTransactionScope(query, this.identityRevalidator), 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  async tenantCreateProvisioningTransaction<T>(work: (scope: TenantCreateProvisioningScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createTenantCreateProvisioningTransactionScope(query, this.identityRevalidator), 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  /** @internal Narrow transaction scope for the provisioning resource adapter. */
  async provisioningResourceTransaction<T>(work: (scope: ProvisioningResourceTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createProvisioningResourceTransactionScope(query, this.identityRevalidator), 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  /** @internal Narrow transaction scope for tenant lifecycle state and purge requests. */
  async tenantLifecycleTransaction<T>(work: (scope: TenantLifecycleTransactionScope) => Promise<T>): Promise<T> {
    return this.run(work, query => createTenantLifecycleTransactionScope(query, this.identityRevalidator), 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  private async run<T, Scope>(work: (scope: Scope) => Promise<T>, createScope: (query: TransactionQuery) => Scope, begin = 'BEGIN',
    beforeWork?: (query: TransactionQuery) => Promise<void>): Promise<T> {
    const client = await this.pool.connect();
    let active = true;
    let broken: Error | undefined;
    const query: TransactionQuery = async (sql, values) => {
      if (!active) throw new TenantError('TRANSACTION_CLOSED');
      return client.query(sql, values);
    };
    try {
      await client.query(begin);
      if (this.lockTimeoutMs !== undefined) await client.query("SELECT set_config('lock_timeout',$1,true)", [`${this.lockTimeoutMs}ms`]);
      if (beforeWork) await beforeWork(query);
      const result = await work(createScope(query));
      active = false;
      await client.query('COMMIT');
      return result;
    } catch (error) {
      active = false;
      try { await client.query('ROLLBACK'); }
      catch (rollbackError) { broken = new Error('ROLLBACK_FAILED', { cause: rollbackError }); throw new AggregateError([error, broken], 'TRANSACTION_FAILED'); }
      throw error;
    } finally {
      active = false;
      client.release(broken);
    }
  }
}
