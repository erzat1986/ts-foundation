import type { DatasourceBinding } from '../model/datasource-binding.js';
import type { ManagementPolicy } from '../model/administration.js';
import type { TenantContext } from '../model/identity.js';
import type { RegistryCategory, RegistryNode } from '../model/registry.js';
import type { AuditEntry, Clock, OutboxEntry } from './index.js';
import type { RequestIdempotencyRepository } from './idempotency.js';

export interface DatasourceBindingPagePosition {
  readonly moduleId: string;
  readonly alias: string;
  readonly id: string;
}

export interface DatasourceBindingRepository {
  getByTenantAndId(tenantId: string, id: string): Promise<DatasourceBinding | null>;
  getExact(tenantId: string, moduleId: string, alias: string): Promise<DatasourceBinding | null>;
  listByTenant(tenantId: string): Promise<readonly DatasourceBinding[]>;
  /** 数据库端按moduleId、alias、id与管理列表一致地稳定分页。 */
  listByTenantPage(tenantId: string, limit: number, after: DatasourceBindingPagePosition | null): Promise<readonly DatasourceBinding[]>;
  /** 只返回当前tenant的默认候选；不同tenant不能因moduleId相同而影响路由。 */
  listFallbackCandidates(tenantId: string, moduleId: string, alias: string): Promise<readonly DatasourceBinding[]>;
  insert(binding: DatasourceBinding): Promise<void>;
  updateVersioned(binding: DatasourceBinding, expectedVersion: number): Promise<void>;
  disableVersioned(tenantId: string, id: string, expectedVersion: number): Promise<DatasourceBinding>;
}

export interface DatasourceBindingTransactionScope {
  readonly bindings: DatasourceBindingRepository;
  readonly idempotency?: RequestIdempotencyRepository;
  readonly registry: {
    lock(category: RegistryCategory): Promise<void>;
    list(category: RegistryCategory): Promise<readonly RegistryNode[]>;
  };
  readonly management: Pick<ManagementPolicy, 'checkManagement'>;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}

export interface DatasourceBindingUnitOfWork {
  transaction<T>(work: (scope: DatasourceBindingTransactionScope) => Promise<T>): Promise<T>;
}

export type DatasourceBindingClock = Clock;
export type DatasourceBindingAuthorizationActor = TenantContext;
