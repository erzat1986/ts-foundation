import { TenantError } from '../model/error.js';
import type { DatasourceBinding, ResolveDatasourceBindingInput, ResolvedDatasourceBinding } from '../model/datasource-binding.js';
import type { DatasourceSourceNode } from '../model/registry.js';
import { normalizePoolPolicy } from './pool-policy.js';

type Match = { readonly binding: DatasourceBinding; readonly rule: ResolvedDatasourceBinding['matchedRule'] };

/** 按已核实的binding与精确target范围选择物理源；本策略不做递归fallback。 */
export function resolveDatasourceBinding(input: ResolveDatasourceBindingInput): ResolvedDatasourceBinding {
  const target = normalizeBinding(input?.binding);
  if (target.state !== 'ACTIVE') throw new TenantError('ROUTE_NOT_CONFIGURED');
  // 精确source不依赖defaults，故不读取fallback候选集。
  const candidates = target.sourceId === null ? normalizeArray(input.candidates, normalizeBinding) : [];
  const sources = normalizeArray(input.sources, normalizeSource);

  let match: Match;
  if (target.sourceId !== null) {
    match = { binding: target, rule: 'EXACT' };
  } else {
    const eligible = candidates.filter(candidate => candidate.id !== target.id && candidate.state === 'ACTIVE' && candidate.isDefault &&
      candidate.alias === target.alias);
    const tenantDefaults = eligible.filter(candidate => candidate.tenantId === target.tenantId && candidate.moduleId !== target.moduleId);
    // MODULE_DEFAULT须等模块owner与授权模型明确后再启用；当前tenant-owned合同只允许tenant默认。
    if (tenantDefaults.length === 0) throw new TenantError('ROUTE_NOT_CONFIGURED');
    if (tenantDefaults.length !== 1) throw new TenantError('CONFLICT');
    match = { binding: tenantDefaults[0]!, rule: 'TENANT_DEFAULT' };
  }

  if (match.binding.sourceId === null) throw new TenantError('ROUTE_NOT_CONFIGURED');
  const sourceMatches = sources.filter(source => source.id === match.binding.sourceId);
  if (sourceMatches.length !== 1 || sourceMatches[0]?.state !== 'ACTIVE') throw new TenantError('INVALID_TREE');
  const source = sourceMatches[0]!;
  const base = source.poolPolicy === undefined ? {} : normalizePoolPolicy(source.poolPolicy);
  // fallback只借用候选source；池参数仍属于本次精确tenant+module+alias绑定。
  const override = target.poolPolicyOverride === undefined ? {} : normalizePoolPolicy(target.poolPolicyOverride);
  const poolPolicy = normalizePoolPolicy({ ...base, ...override });

  return {
    bindingId: target.id,
    tenantId: target.tenantId,
    moduleId: target.moduleId,
    alias: target.alias,
    matchedRule: match.rule,
    source,
    poolPolicy,
  };
}

function normalizeBinding(value: unknown): DatasourceBinding {
  const id = read(value, 'id'); const tenantId = read(value, 'tenantId'); const moduleId = read(value, 'moduleId');
  const alias = read(value, 'alias'); const sourceId = read(value, 'sourceId'); const fallbackOrder = read(value, 'fallbackOrder');
  const isDefault = read(value, 'isDefault'); const buildState = read(value, 'buildState'); const state = read(value, 'state'); const version = read(value, 'version');
  if (!validText(id, 128) || !validText(tenantId, 128) || !validText(moduleId, 128) || !validText(alias, 128) ||
      (sourceId !== null && !validText(sourceId, 128)) || !['TENANT_FIRST', 'MODULE_FIRST'].includes(String(fallbackOrder)) ||
      typeof isDefault !== 'boolean' || !validBuildState(buildState) ||
      !['ACTIVE', 'INACTIVE', 'DELETED'].includes(String(state)) || !Number.isSafeInteger(version) || Number(version) < 1) {
    throw new TenantError('INVALID_INPUT');
  }
  const override = readOptional(value, 'poolPolicyOverride');
  return {
    id, tenantId, moduleId, alias, sourceId: sourceId as string | null,
    fallbackOrder: fallbackOrder as DatasourceBinding['fallbackOrder'], isDefault,
    buildState: buildState as number | null, state: state as DatasourceBinding['state'], version: version as number,
    ...(override === undefined ? {} : { poolPolicyOverride: normalizePoolPolicy(override) }),
  };
}

function normalizeSource(value: unknown): DatasourceSourceNode {
  if (read(value, 'category') !== 'DATASOURCE' || read(value, 'nodeType') !== 'SOURCE') throw new TenantError('INVALID_INPUT');
  const id = read(value, 'id'); const parentId = read(value, 'parentId'); const name = read(value, 'name');
  const orderKey = read(value, 'orderKey'); const state = read(value, 'state'); const version = read(value, 'version');
  const adapterType = read(value, 'adapterType'); const secretConfigured = read(value, 'secretConfigured'); const description = read(value, 'description');
  if (!validText(id, 128) || (parentId !== null && !validText(parentId, 128)) || !validText(name, 200) || !validText(orderKey, 128) ||
      !['ACTIVE', 'INACTIVE', 'DELETED'].includes(String(state)) || !Number.isSafeInteger(version) || Number(version) < 1 ||
      !validText(adapterType, 128) || typeof secretConfigured !== 'boolean' || (description !== null && !validText(description, 2_000))) {
    throw new TenantError('INVALID_INPUT');
  }
  const poolPolicy = readOptional(value, 'poolPolicy');
  return {
    category: 'DATASOURCE', nodeType: 'SOURCE', id, parentId: parentId as string | null, name, orderKey,
    state: state as DatasourceSourceNode['state'], version: version as number, adapterType,
    ...(poolPolicy === undefined ? {} : { poolPolicy: normalizePoolPolicy(poolPolicy) }),
    secretConfigured, description: description as string | null,
  };
}

function normalizeArray<T>(value: unknown, normalize: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new TenantError('INVALID_INPUT');
  try { return Array.from(value as readonly unknown[], normalize); } catch (error) {
    if (error instanceof TenantError) throw error;
    throw new TenantError('INVALID_INPUT');
  }
}

function read(value: unknown, key: string): unknown {
  const result = readOptional(value, key);
  if (result === undefined) throw new TenantError('INVALID_INPUT');
  return result;
}
function readOptional(value: unknown, key: string): unknown {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return undefined;
    if (!descriptor.enumerable || !('value' in descriptor)) throw new Error();
    return descriptor.value;
  } catch { throw new TenantError('INVALID_INPUT'); }
}
function validText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim() === value;
}
function validBuildState(value: unknown): value is number | null {
  return value === null || Number.isInteger(value) && Number(value) >= -2_147_483_648 && Number(value) <= 2_147_483_647;
}
