import { TenantError } from '../model/error.js';
import type { ResolvedThirdMapping, ThirdPartyTenantMapping } from '../model/third-mapping.js';

export const MAX_THIRD_MAPPING_LINEAGE = 64;
const MAX_CANDIDATES = 50_000;
const MAX_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 500;

interface MappingResolutionInput {
  readonly tenantId: string;
  readonly systemCode: string;
  readonly candidates: readonly ThirdPartyTenantMapping[];
}
export interface EffectiveThirdMappingInput extends MappingResolutionInput {
  readonly tenantLineage: readonly string[];
}

export function resolveThirdMappingExact(input: MappingResolutionInput): ResolvedThirdMapping | null {
  const normalized = validateInput(input);
  return resolveAtTenants(normalized, [normalized.tenantId]);
}

export function resolveThirdMappingEffective(input: EffectiveThirdMappingInput): ResolvedThirdMapping | null {
  const normalized = validateInput(input);
  const lineage = readField(input, 'tenantLineage');
  const tenants = validateLineage(normalized.tenantId, lineage);
  return resolveAtTenants(normalized, tenants);
}

function resolveAtTenants(input: MappingResolutionInput, tenantIds: readonly string[]): ResolvedThirdMapping | null {
  const byTenant = new Map<string, ThirdPartyTenantMapping>();
  const candidates = readField(input, 'candidates');
  if (!Array.isArray(candidates) || candidates.length > MAX_CANDIDATES) throw new TenantError('INVALID_INPUT');
  for (let index = 0; index < candidates.length; index++) {
    const candidate = readArrayItem(candidates, index);
    const tenantId = readField(candidate, 'tenantId');
    const systemCode = readField(candidate, 'systemCode');
    if (typeof tenantId !== 'string' || !tenantIds.includes(tenantId) || systemCode !== input.systemCode) continue;
    const mapping = snapshotMapping(candidate);
    if (mapping.state !== 'ACTIVE') continue;
    if (byTenant.has(tenantId)) throw new TenantError('INVALID_TREE');
    byTenant.set(tenantId, mapping);
  }
  for (const tenantId of tenantIds) {
    const mapping = byTenant.get(tenantId);
    if (mapping) return { sourceTenantId: tenantId, mapping };
  }
  return null;
}

function validateInput(value: unknown): MappingResolutionInput {
  const tenantId = readField(value, 'tenantId');
  const systemCode = readField(value, 'systemCode');
  const candidates = readField(value, 'candidates');
  if (!validId(tenantId) || !validId(systemCode) || !Array.isArray(candidates)) throw new TenantError('INVALID_INPUT');
  return value as MappingResolutionInput;
}

function validateLineage(targetTenantId: string, value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) throw new TenantError('INVALID_INPUT');
  if (value.length > MAX_THIRD_MAPPING_LINEAGE) throw new TenantError('MAX_DEPTH');
  const result: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const tenantId = readArrayItem(value, index);
    if (!validId(tenantId) || result.includes(tenantId)) throw new TenantError('INVALID_INPUT');
    result.push(tenantId);
  }
  if (result[0] !== targetTenantId) throw new TenantError('INVALID_INPUT');
  return result;
}

function snapshotMapping(value: unknown): ThirdPartyTenantMapping {
  const id = readField(value, 'id');
  const tenantId = readField(value, 'tenantId');
  const systemCode = readField(value, 'systemCode');
  const state = readField(value, 'state');
  const version = readField(value, 'version');
  if (!validId(id) || !validId(tenantId) || !validId(systemCode) || (state !== 'ACTIVE' && state !== 'INACTIVE') ||
      !Number.isSafeInteger(version) || Number(version) < 1) throw new TenantError('INVALID_TREE');
  const optionalText = (key: string): string | null | undefined => {
    const field = readOptionalField(value, key);
    if (field !== undefined && field !== null && (typeof field !== 'string' || field.length > MAX_TEXT_LENGTH)) throw new TenantError('INVALID_TREE');
    return field as string | null | undefined;
  };
  const systemName = optionalText('systemName');
  const parameterName = optionalText('parameterName');
  const externalTenantId = optionalText('externalTenantId');
  const externalTenantCode = optionalText('externalTenantCode');
  const externalTenantName = optionalText('externalTenantName');
  const description = readOptionalField(value, 'description');
  if (description !== undefined && description !== null && (typeof description !== 'string' || description.length > 2_000)) {
    throw new TenantError('INVALID_TREE');
  }
  const secretConfigured = readOptionalField(value, 'secretConfigured');
  if (typeof secretConfigured !== 'boolean' || state === 'ACTIVE' && (typeof externalTenantId !== 'string' || !externalTenantId.trim() || externalTenantId.trim() !== externalTenantId)) throw new TenantError('INVALID_TREE');
  const snapshot = {
    id, tenantId, systemCode,
    ...(systemName !== undefined ? { systemName } : {}),
    ...(parameterName !== undefined ? { parameterName } : {}),
    ...(externalTenantId !== undefined ? { externalTenantId } : {}),
    ...(externalTenantCode !== undefined ? { externalTenantCode } : {}),
    ...(externalTenantName !== undefined ? { externalTenantName } : {}),
    ...(description !== undefined ? { description: description as string | null } : {}),
    secretConfigured,
    version: version as number,
  };
  return state === 'ACTIVE'
    ? { ...snapshot, externalTenantId: externalTenantId as string, state: 'ACTIVE' }
    : { ...snapshot, ...(externalTenantId !== undefined ? { externalTenantId } : {}), state: 'INACTIVE' };
}

function readField(value: unknown, key: string): unknown {
  const field = readOptionalField(value, key);
  if (field === undefined) throw new TenantError('INVALID_INPUT');
  return field;
}
function readArrayItem(value: readonly unknown[], index: number): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) throw new Error();
    return descriptor.value;
  } catch {
    throw new TenantError('INVALID_INPUT');
  }
}
function readOptionalField(value: unknown, key: string): unknown {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return undefined;
    if (!('value' in descriptor) || !descriptor.enumerable) throw new Error();
    return descriptor.value;
  } catch {
    throw new TenantError('INVALID_INPUT');
  }
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && value.trim() === value;
}
