import type { ConfigValue } from './config.js';

export type ConfigScope = { readonly type: 'PLATFORM' } | { readonly type: 'TENANT'; readonly tenantId: string };
export type ConfigNodeState = 'ACTIVE' | 'INACTIVE' | 'DELETED';
interface ConfigNodeBase {
  readonly id: string;
  readonly parentId: string | null;
  readonly scope: ConfigScope;
  readonly name: string;
  readonly orderKey: string;
  readonly state: ConfigNodeState;
  readonly version: number;
}
export interface ConfigGroupNode extends ConfigNodeBase { readonly type: 'GROUP'; }
interface ConfigValueNodeBase extends ConfigNodeBase {
  readonly type: 'VALUE';
  readonly namespace: string;
  readonly key: string;
}
type SecretConfigPlaceholder = { readonly mode: 'SET'; readonly value: null };
export type ConfigValueNode = ConfigValueNodeBase & (
  | { readonly setting: ConfigValue; readonly secretConfigured?: false }
  | { readonly setting: SecretConfigPlaceholder; readonly secretConfigured: true }
);
export type NewConfigValueNode = ConfigValueNode extends infer Node
  ? Node extends ConfigValueNode ? Omit<Node, 'id'> : never
  : never;
export type ConfigNode = ConfigGroupNode | ConfigValueNode;
