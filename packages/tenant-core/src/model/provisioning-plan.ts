export type ProvisioningTargetKind = 'CREATE_NEW' | 'ADOPT_EXISTING';

export interface ProvisioningRouteTarget {
  readonly moduleId: string;
  readonly alias: string;
  readonly expectedBindingVersion: number | null;
}

/** 可公开保存的开通快照；targetRef/policyId均为宿主定义的不透明非秘密标识。 */
export interface ProvisioningPlan {
  readonly tenantId: string;
  readonly version: number;
  readonly targetKind: ProvisioningTargetKind;
  readonly providerId: string;
  readonly targetRef: string;
  readonly migrationPolicyId: string;
  readonly routes: readonly ProvisioningRouteTarget[];
  readonly createdAt: string;
}

export interface PutProvisioningPlanCommand {
  readonly tenantId: string;
  readonly expectedVersion: number | null;
  readonly targetKind: ProvisioningTargetKind;
  readonly providerId: string;
  readonly targetRef: string;
  readonly migrationPolicyId: string;
  readonly routes: readonly ProvisioningRouteTarget[];
}
