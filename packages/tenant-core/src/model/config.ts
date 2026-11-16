export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type ConfigValue = { readonly mode: 'SET'; readonly value: JsonValue } | { readonly mode: 'CLEAR' };
export interface ResolvedConfig {
  readonly namespace: string;
  readonly key: string;
  readonly setting: ConfigValue;
  readonly sourceTenantId: string | null;
  readonly inheritancePath: readonly string[];
  readonly version: number;
}
