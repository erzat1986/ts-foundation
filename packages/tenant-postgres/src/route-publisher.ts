import { randomUUID } from 'node:crypto';
import { TenantError } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator, ResolvedRoute, TenantContext } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { Pool, PoolClient } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';
import { PgDatasourceBindingRepository } from './datasource-binding-repository.js';
import { PgManagementPolicy } from './management-policy.js';
import { PgRegistryRepository } from './registry-repository.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { selectRouteSource, validateRouteRequest } from './route-resolver.js';
import type { RouteRequest } from './route-resolver.js';

export interface PgRoutePublisherOptions {
  readonly lockTimeoutMs?: number;
  readonly identityRevalidator?: IdentityRevalidator;
}

export class PgRoutePublisher {
  private readonly barrier: PgSecurityBarrier;
  private readonly identityRevalidator: IdentityRevalidator | undefined;

  constructor(pool: Pool, options: PgRoutePublisherOptions = {}) {
    if (options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function') {
      throw new TenantError('INVALID_INPUT');
    }
    this.barrier = new PgSecurityBarrier(pool, options);
    this.identityRevalidator = options.identityRevalidator;
  }

  /** 首次发布省略版本，再发布必须提供当前版本。 */
  async publish(actor: TenantContext, request: RouteRequest): Promise<ResolvedRoute> {
    return this.barrier.withExclusiveTransaction(query => this.publishOnQuery(actor, request, query));
  }

  /** 在调用方事务内发布；失败处理与 COMMIT/ROLLBACK 均由调用方负责。 */
  async publishInTransaction(actor: TenantContext, request: RouteRequest, client: PoolClient): Promise<ResolvedRoute> {
    const query: TransactionQuery = (sql, values) => client.query(sql, values);
    return this.barrier.withExclusiveQuery(query, transactionQuery => this.publishOnQuery(actor, request, transactionQuery));
  }

  private async publishOnQuery(actor: TenantContext, request: RouteRequest, query: TransactionQuery): Promise<ResolvedRoute> {
    assertTrustedContext(actor);
    const { tenantId, moduleId, alias, expectedVersion } = validateRouteRequest(request);
    await new PgManagementPolicy(query, this.identityRevalidator).checkManagement(actor, tenantId, 'module-route:manage');
    const registry = new PgRegistryRepository(query);
    await registry.lock('MODULE');
    await registry.lock('DATASOURCE');
    const bindings = new PgDatasourceBindingRepository(query);
    const binding = await bindings.getExact(tenantId, moduleId, alias);
    if (!binding || binding.state !== 'ACTIVE') throw new TenantError('ROUTE_NOT_CONFIGURED');
    const { source, matchedRule } = await selectRouteSource(query, binding);
    const stored = (await query<{ id: string; source_id: string; version: number }>(
      'SELECT id,source_id,version FROM foundation.data_route WHERE binding_id=$1', [binding.id],
    )).rows[0];
    if (stored?.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
    // 物理库切换必须经受控租户迁移流程完成停写、复制与校验，再切换路由。 / Physical database changes must use the controlled tenant migration flow to quiesce writes, copy and verify data, then switch the route.
    if (stored && stored.source_id !== source.id) throw new TenantError('CONFLICT');
    const routeId = stored?.id ?? randomUUID();
    const version = (stored?.version ?? 0) + 1;
    if (version > 2_147_483_647) throw new TenantError('VERSION_CONFLICT');
    await query(
      `INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
       VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(binding_id) DO UPDATE SET binding_version=EXCLUDED.binding_version,
         matched_rule=EXCLUDED.matched_rule,version=EXCLUDED.version`,
      [routeId, binding.id, binding.version, source.id, matchedRule, version],
    );
    return { routeId, tenantId, sourceId: source.id, version, matchedRule };
  }
}
