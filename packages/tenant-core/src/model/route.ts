export type FallbackOrder = 'TENANT_FIRST' | 'MODULE_FIRST';
export interface RouteBinding {
  readonly id: string;
  readonly tenantId: string;
  readonly moduleId: string;
  readonly alias: string;
  readonly sourceId: string | null;
  readonly fallbackOrder: FallbackOrder;
  readonly version: number;
}
export interface ResolvedRoute {
  readonly routeId: string;
  readonly tenantId: string;
  readonly sourceId: string;
  readonly version: number;
  readonly matchedRule: 'EXACT' | 'TENANT_DEFAULT' | 'MODULE_DEFAULT';
}
