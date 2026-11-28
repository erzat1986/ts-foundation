export type RegistryCategory = 'MODULE' | 'RESOURCE' | 'DATASOURCE';
export type RegistryNodeState = 'ACTIVE' | 'INACTIVE' | 'DELETED';

interface RegistryNodeBase {
  readonly category: RegistryCategory;
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly orderKey: string;
  readonly state: RegistryNodeState;
  readonly version: number;
}
export interface ModuleRegistryNode extends RegistryNodeBase {
  readonly category: 'MODULE';
  readonly code: string | null;
  readonly serviceName: string | null;
  readonly description: string | null;
}
export interface ResourceRegistryNode extends RegistryNodeBase {
  readonly category: 'RESOURCE';
  readonly code?: string | null;
  readonly clientType: string | null;
  readonly resType: string | null;
  readonly pagePath: string | null;
  readonly icon: string | null;
  readonly glyph: string | null;
  readonly description: string | null;
}
export interface PoolPolicy {
  readonly maxPoolSize?: number;
  readonly minIdle?: number;
  readonly maxLifetimeMs?: number;
  readonly idleTimeoutMs?: number;
  readonly connectionTimeoutMs?: number;
}
export interface DatasourceGroupNode extends RegistryNodeBase {
  readonly category: 'DATASOURCE';
  readonly nodeType: 'GROUP';
  readonly description: string | null;
}
export interface DatasourceSourceNode extends RegistryNodeBase {
  readonly category: 'DATASOURCE';
  readonly nodeType: 'SOURCE';
  readonly adapterType: string;
  readonly poolPolicy?: PoolPolicy;
  /** 只标识SecretStore中是否已有凭据，不暴露SecretRef或秘密值。 */
  readonly secretConfigured: boolean;
  readonly description: string | null;
}
export type RegistryNode = ModuleRegistryNode | ResourceRegistryNode | DatasourceGroupNode | DatasourceSourceNode;
export interface RegistryTreeEntry {
  readonly node: RegistryNode;
  readonly path: readonly string[];
  readonly depth: number;
  readonly isLeaf: boolean;
}
