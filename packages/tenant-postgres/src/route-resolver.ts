import { resolveDatasourceBinding, TenantError } from '@ts-foundation/tenant-core';
import type { DatasourceBinding, DatasourceSourceNode, ResolvedRoute } from '@ts-foundation/tenant-core';
import { PgDatasourceBindingRepository } from './datasource-binding-repository.js';
import { PgRegistryRepository } from './registry-repository.js';
import type { TransactionQuery } from './tenant-repository.js';

export interface RouteRequest {
  readonly tenantId: string;
  readonly moduleId: string;
  readonly alias: string;
  readonly expectedVersion?: number;
}

export function validateRouteRequest(request: RouteRequest): RouteRequest {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TenantError('INVALID_INPUT');
  const { tenantId, moduleId, alias, expectedVersion } = request;
  if (![tenantId, moduleId, alias].every(id => typeof id === 'string' && id.length > 0 && id.length <= 128 && id.trim() === id)
    || (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1))) {
    throw new TenantError('INVALID_INPUT');
  }
  return { tenantId, moduleId, alias, ...(expectedVersion === undefined ? {} : { expectedVersion }) };
}

export async function selectRouteSource(query: TransactionQuery, binding: DatasourceBinding) {
  const bindings = new PgDatasourceBindingRepository(query);
  const candidates = binding.sourceId === null
    ? await bindings.listFallbackCandidates(binding.tenantId, binding.moduleId, binding.alias) : [];
  const sources = (await new PgRegistryRepository(query).list('DATASOURCE')).filter(
    (node): node is DatasourceSourceNode => node.category === 'DATASOURCE' && node.nodeType === 'SOURCE',
  );
  return resolveDatasourceBinding({ binding, candidates, sources });
}

/** 由业务许可读取已发布路由，配置预览不会直接参与数据面选库。 */
export async function resolveRoute(query: TransactionQuery, request: RouteRequest): Promise<ResolvedRoute> {
  const { tenantId, moduleId, alias, expectedVersion } = validateRouteRequest(request);
  const { rows } = await query<ResolvedRoute & { bindingVersion: string }>(
    `SELECT r.id AS "routeId", b.tenant_id AS "tenantId", r.source_id AS "sourceId",
            r.version, b.version::text AS "bindingVersion", r.matched_rule AS "matchedRule"
       FROM foundation.datasource_binding b
       JOIN foundation.data_route r ON r.binding_id=b.id AND r.binding_version=b.version
       JOIN foundation.registry_node s ON s.category='DATASOURCE' AND s.id=r.source_id
      WHERE b.tenant_id=$1 AND b.module_id=$2 AND b.alias=$3 AND b.state='ACTIVE'
        AND s.node_type='SOURCE' AND s.state='ACTIVE'
        AND ((r.matched_rule='EXACT' AND r.source_id=b.source_id)
          OR (r.matched_rule<>'EXACT' AND b.source_id IS NULL))`,
    [tenantId, moduleId, alias],
  );
  const route = rows[0];
  if (!route) throw new TenantError('ROUTE_NOT_CONFIGURED');
  if (expectedVersion !== undefined && route.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
  if (route.matchedRule !== 'EXACT') {
    const binding = await new PgDatasourceBindingRepository(query).getExact(tenantId, moduleId, alias);
    if (!binding || binding.state !== 'ACTIVE' || String(binding.version) !== route.bindingVersion) {
      throw new TenantError('ROUTE_NOT_CONFIGURED');
    }
    const selected = await selectRouteSource(query, binding);
    if (selected.source.id !== route.sourceId || selected.matchedRule !== route.matchedRule) {
      throw new TenantError('ROUTE_NOT_CONFIGURED');
    }
  }
  return { routeId: route.routeId, tenantId: route.tenantId, sourceId: route.sourceId,
    version: route.version, matchedRule: route.matchedRule };
}
