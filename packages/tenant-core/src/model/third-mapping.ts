export type ThirdMappingState = 'ACTIVE' | 'INACTIVE';

// 秘密值与引用不属于可返回映射模型，避免实体被意外序列化到普通API。
interface ThirdPartyTenantMappingBase {
  readonly id: string;
  readonly tenantId: string;
  readonly systemCode: string;
  readonly systemName?: string | null;
  readonly parameterName?: string | null;
  readonly externalTenantId?: string | null;
  readonly externalTenantCode?: string | null;
  readonly externalTenantName?: string | null;
  readonly description?: string | null;
  readonly secretConfigured: boolean;
  readonly version: number;
}

export type ThirdPartyTenantMapping = ThirdPartyTenantMappingBase & (
  | { readonly state: 'ACTIVE'; readonly externalTenantId: string }
  | { readonly state: 'INACTIVE'; readonly externalTenantId?: string | null }
);

export interface ThirdPartyTenantMappingPage {
  readonly items: readonly ThirdPartyTenantMapping[];
  readonly nextCursor: string | null;
}

export interface ResolvedThirdMapping {
  readonly sourceTenantId: string;
  readonly mapping: ThirdPartyTenantMapping;
}

export interface EffectiveThirdMappingPage {
  readonly items: readonly ResolvedThirdMapping[];
  readonly nextCursor: string | null;
}
