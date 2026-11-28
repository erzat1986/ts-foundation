export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type ConfigValue = { readonly mode: 'SET'; readonly value: JsonValue } | { readonly mode: 'CLEAR' };
interface ResolvedConfigBase {
  readonly originNodeId: string;
  readonly namespace: string;
  readonly key: string;
  readonly sourceTenantId: string | null;
  readonly inheritancePath: readonly string[];
  readonly version: number;
}
/** 秘密配置只返回已配置标记，不与普通配置值并存。 */
export type ResolvedConfig = ResolvedConfigBase & (
  | { readonly setting: ConfigValue; readonly secretConfigured?: never }
  | { readonly setting?: never; readonly secretConfigured: true }
);
export interface ResolvedConfigPage {
  readonly items: readonly ResolvedConfig[];
  readonly nextCursor: string | null;
}
