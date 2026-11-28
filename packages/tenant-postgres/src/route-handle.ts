import { TenantError } from '@ts-foundation/tenant-core';
import type { ResolvedRoute } from '@ts-foundation/tenant-core';
import type { AuthorizedOperationContext } from './business-permit.js';

export interface RouteHandle {
  readonly routeId: string;
}

const issuedRoutes = new WeakMap<RouteHandle, {
  readonly permit: AuthorizedOperationContext;
  readonly route: ResolvedRoute;
}>();

/** 包内使用：完成当前许可的路由解析后才签发。 */
export function issueRouteHandle(permit: AuthorizedOperationContext, route: ResolvedRoute): RouteHandle {
  if (permit.signal.aborted) throw new TenantError('INVALID_LEASE');
  const handle = Object.freeze({ routeId: route.routeId });
  issuedRoutes.set(handle, { permit, route: Object.freeze({ ...route }) });
  return handle;
}

/** 正常结束也须注销句柄，信号只负责处理异常中止。 */
export function releaseRouteHandle(handle: RouteHandle): void {
  issuedRoutes.delete(handle);
}

export function requireRouteHandle(
  permit: AuthorizedOperationContext,
  handle: RouteHandle,
  tenantId: string,
  currentVersion: number,
): ResolvedRoute {
  if (handle === null || (typeof handle !== 'object' && typeof handle !== 'function')) throw new TenantError('INVALID_LEASE');
  const issued = issuedRoutes.get(handle);
  if (!issued || issued.permit !== permit || permit.signal.aborted) throw new TenantError('INVALID_LEASE');
  if (issued.route.tenantId !== tenantId) throw new TenantError('FORBIDDEN');
  if (issued.route.version !== currentVersion) throw new TenantError('VERSION_CONFLICT');
  return issued.route;
}
