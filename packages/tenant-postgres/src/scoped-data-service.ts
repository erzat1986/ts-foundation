import { TenantError } from '@ts-foundation/tenant-core';
import type { BusinessScope, ResolvedRoute, TenantContext } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgBusinessPermitService } from './business-permit.js';
import type { AuthorizedOperationOptions } from './business-permit.js';
import { runScopedTransaction } from './data-scope.js';
import { PgRoutePoolManager } from './pool-manager.js';
import { requireRouteHandle } from './route-handle.js';
import type { RouteRequest } from './route-resolver.js';
import type { TransactionQuery } from './tenant-repository.js';

export interface PgScopedDataOptions {
  /** 宿主按已验证的发布路由配置应用角色连接池。 */
  readonly createPool: (route: ResolvedRoute) => Pool;
  readonly lockTimeoutMs?: number;
}

export class PgScopedDataService {
  private readonly permits: PgBusinessPermitService;
  private readonly pools: PgRoutePoolManager;

  constructor(controlPool: Pool, options: PgScopedDataOptions) {
    if (typeof options?.createPool !== 'function') throw new TenantError('INVALID_INPUT');
    this.permits = new PgBusinessPermitService(controlPool, options);
    this.pools = new PgRoutePoolManager(options.createPool);
  }

  runScopedTransaction<T>(
    actor: TenantContext,
    scope: BusinessScope,
    kind: 'READ' | 'WRITE',
    route: Omit<RouteRequest, 'tenantId'>,
    work: (query: TransactionQuery) => Promise<T>,
    options: Omit<AuthorizedOperationOptions, 'route'> = {},
  ): Promise<T> {
    if (!route || typeof work !== 'function') throw new TenantError('INVALID_INPUT');
    // 数据面操作只能访问当前可信上下文选中的租户，不能借另一租户的有效grant跨scope复用。
    if (!scope || typeof scope.targetTenantId !== 'string' || scope.targetTenantId !== actor?.selectedTenantId) {
      throw new TenantError('FORBIDDEN');
    }
    const targetTenantId = scope.targetTenantId;
    return this.permits.runAuthorizedOperation(actor, scope, kind, permit => {
      if (!permit.routeHandle || permit.routeVersion === undefined) throw new TenantError('INVALID_LEASE');
      const resolved = requireRouteHandle(permit, permit.routeHandle, targetTenantId, permit.routeVersion);
      return this.pools.withPool(resolved, pool => runScopedTransaction(pool, resolved.tenantId, kind, permit.signal, work, kind === 'WRITE' ? { ...resolved, effectId: permit.effectId } : undefined));
    }, { ...options, route });
  }

  close(): Promise<void> {
    return this.pools.close();
  }
}
