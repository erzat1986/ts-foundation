import type { PoolPolicy, DatasourceSourceNode } from './registry.js';

export type DatasourceFallbackOrder = 'TENANT_FIRST' | 'MODULE_FIRST';
export type DatasourceBindingState = 'ACTIVE' | 'INACTIVE' | 'DELETED';

/** 将租户模块中的逻辑别名绑定到平台登记的物理数据源。 */
export interface DatasourceBinding {
  readonly id: string;
  readonly tenantId: string;
  readonly moduleId: string;
  readonly alias: string;
  readonly sourceId: string | null;
  readonly fallbackOrder: DatasourceFallbackOrder;
  readonly isDefault: boolean;
  readonly buildState: number | null;
  readonly state: DatasourceBindingState;
  readonly version: number;
  /** 当前binding版本已发布到数据面的规则；新改动未发布时省略。 */
  readonly matchedRule?: 'EXACT' | 'TENANT_DEFAULT' | 'MODULE_DEFAULT';
  readonly poolPolicyOverride?: PoolPolicy;
}

export interface ResolveDatasourceBindingInput {
  readonly binding: DatasourceBinding;
  readonly candidates: readonly DatasourceBinding[];
  readonly sources: readonly DatasourceSourceNode[];
}

export interface ResolvedDatasourceBinding {
  readonly bindingId: string;
  readonly tenantId: string;
  readonly moduleId: string;
  readonly alias: string;
  readonly matchedRule: 'EXACT' | 'TENANT_DEFAULT' | 'MODULE_DEFAULT';
  readonly source: DatasourceSourceNode;
  readonly poolPolicy: PoolPolicy;
}
