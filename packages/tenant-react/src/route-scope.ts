/** A tenant route must not render scoped data until the host session selects that same tenant. */
export function tenantRouteMatchesScope(routeTenantId: string | undefined, currentTenantId: string): boolean {
  return routeTenantId === undefined || routeTenantId === currentTenantId;
}
