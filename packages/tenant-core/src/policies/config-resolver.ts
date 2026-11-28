import { TenantError } from '../model/error.js';
import type { ConfigValue, ResolvedConfig } from '../model/config.js';
import { snapshotConfigValue } from './config-tree.js';

/** 单层中一个可解析的VALUE配置；GROUP与secretRef不进入此策略。 */
interface ConfigCandidateBase {
  readonly originNodeId: string;
  readonly namespace: string;
  readonly key: string;
  /** null表示平台默认值。 */
  readonly sourceTenantId: string | null;
  readonly version: number;
}
/** secret候选不允许携带普通setting；SecretRef只由宿主密钥适配器解析。 */
export type ConfigCandidate = ConfigCandidateBase & (
  | { readonly setting: ConfigValue; readonly secretConfigured?: false }
  | { readonly setting?: never; readonly secretConfigured: true }
);

export interface ResolveConfigValueInput {
  readonly targetTenantId: string;
  /** 必须按目标租户到根租户排列，平台默认由候选项表达并始终最后查找。 */
  readonly tenantLineage: readonly string[];
  readonly namespace: string;
  readonly key: string;
  readonly candidates: readonly ConfigCandidate[];
}

/**
 * 以目标租户、最近父级、祖先、平台默认的顺序解析单个配置。
 * SET的任何JSON值都原样保留；CLEAR是已命中的值并终止继承。
 */
export function resolveConfigValue(input: ResolveConfigValueInput): ResolvedConfig | null {
  try {
    return resolveConfigValueValidated(input);
  } catch (error) {
    if (error instanceof TenantError) throw error;
    throw new TenantError('INVALID_INPUT');
  }
}

function resolveConfigValueValidated(input: ResolveConfigValueInput): ResolvedConfig | null {
  if (!input || typeof input !== 'object' || typeof input.targetTenantId !== 'string' || !input.targetTenantId || input.targetTenantId.trim() !== input.targetTenantId ||
      typeof input.namespace !== 'string' || !input.namespace || input.namespace.trim() !== input.namespace ||
      typeof input.key !== 'string' || !input.key || input.key.trim() !== input.key ||
      !Array.isArray(input.tenantLineage) || input.tenantLineage.length === 0 ||
      input.tenantLineage[0] !== input.targetTenantId ||
      Array.from(input.tenantLineage).some(id => typeof id !== 'string' || !id || id.trim() !== id) ||
      new Set(input.tenantLineage).size !== input.tenantLineage.length || !Array.isArray(input.candidates)) {
    throw new TenantError('INVALID_INPUT');
  }

  const lineage = new Map(input.tenantLineage.map((id, index) => [id, index]));
  const byScope = new Map<string | null, ConfigCandidate>();
  for (const candidate of input.candidates) {
    if (!candidate || typeof candidate !== 'object' ||
        typeof candidate.namespace !== 'string' || !candidate.namespace || candidate.namespace.trim() !== candidate.namespace ||
        typeof candidate.key !== 'string' || !candidate.key || candidate.key.trim() !== candidate.key) {
      throw new TenantError('INVALID_INPUT');
    }
    if (candidate.namespace !== input.namespace || candidate.key !== input.key) continue;
    if (candidate.sourceTenantId !== null && (typeof candidate.sourceTenantId !== 'string' || !candidate.sourceTenantId || candidate.sourceTenantId.trim() !== candidate.sourceTenantId)) {
      throw new TenantError('INVALID_INPUT');
    }
    if (candidate.sourceTenantId !== null && !lineage.has(candidate.sourceTenantId)) continue;
    if (typeof candidate.originNodeId !== 'string' || !candidate.originNodeId || candidate.originNodeId.trim() !== candidate.originNodeId ||
        !Number.isSafeInteger(candidate.version) || candidate.version < 1) throw new TenantError('INVALID_INPUT');
    if (candidate.secretConfigured !== undefined && typeof candidate.secretConfigured !== 'boolean') throw new TenantError('INVALID_INPUT');
    if (candidate.secretConfigured === true ? candidate.setting !== undefined : candidate.setting === undefined) throw new TenantError('INVALID_INPUT');
    const setting = candidate.secretConfigured ? undefined : snapshotConfigValue(candidate.setting!);
    if (byScope.has(candidate.sourceTenantId)) throw new TenantError('INVALID_INPUT');
    byScope.set(candidate.sourceTenantId, { ...candidate, ...(setting === undefined ? {} : { setting }) });
  }

  for (let index = 0; index < input.tenantLineage.length; index += 1) {
    const sourceTenantId = input.tenantLineage[index]!;
    const candidate = byScope.get(sourceTenantId);
    if (candidate) return resolved(candidate, input.namespace, input.key, input.tenantLineage.slice(0, index + 1));
  }
  const platform = byScope.get(null);
  return platform ? resolved(platform, input.namespace, input.key, [...input.tenantLineage]) : null;
}

function resolved(candidate: ConfigCandidate, namespace: string, key: string, inheritancePath: readonly string[]): ResolvedConfig {
  return {
    originNodeId: candidate.originNodeId,
    namespace,
    key,
    ...(candidate.secretConfigured === true ? { secretConfigured: true as const } : { setting: candidate.setting! }),
    sourceTenantId: candidate.sourceTenantId,
    inheritancePath,
    version: candidate.version,
  };
}
