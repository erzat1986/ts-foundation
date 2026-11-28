import { TenantError } from '../model/error.js';
import type { PoolPolicy } from '../model/registry.js';

export const MAX_REGISTRY_POOL_SIZE = 1_000;
export const MAX_REGISTRY_POOL_TIMEOUT_MS = 300_000;
export const MAX_REGISTRY_POOL_LIFETIME_MS = 2_592_000_000;

const poolPolicyKeys = ['maxPoolSize', 'minIdle', 'maxLifetimeMs', 'idleTimeoutMs', 'connectionTimeoutMs'] as const;

/** 对来源基础值和binding覆盖使用同一份白名单、范围与交叉字段合同。 */
export function normalizePoolPolicy(value: unknown): PoolPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TenantError('INVALID_INPUT');
  let keys: PropertyKey[];
  try { keys = Reflect.ownKeys(value); } catch { throw new TenantError('INVALID_INPUT'); }
  if (keys.some(key => typeof key !== 'string' || !poolPolicyKeys.includes(key as typeof poolPolicyKeys[number]))) throw new TenantError('INVALID_INPUT');

  const result: Partial<Record<typeof poolPolicyKeys[number], number>> = {};
  for (const key of poolPolicyKeys) {
    const item = readOptional(value, key);
    if (item === undefined) continue;
    if (!Number.isSafeInteger(item) || Number(item) < (key === 'minIdle' || key === 'maxLifetimeMs' || key === 'idleTimeoutMs' ? 0 : 1)) {
      throw new TenantError('INVALID_INPUT');
    }
    const upperBound = key === 'maxPoolSize' || key === 'minIdle' ? MAX_REGISTRY_POOL_SIZE :
      key === 'connectionTimeoutMs' ? MAX_REGISTRY_POOL_TIMEOUT_MS : MAX_REGISTRY_POOL_LIFETIME_MS;
    if (Number(item) > upperBound) throw new TenantError('INVALID_INPUT');
    result[key] = Number(item);
  }
  if (result.minIdle !== undefined && result.maxPoolSize !== undefined && result.minIdle > result.maxPoolSize) {
    throw new TenantError('INVALID_INPUT');
  }
  return result;
}

function readOptional(value: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return undefined;
    if (!descriptor.enumerable || !('value' in descriptor)) throw new Error();
    return descriptor.value;
  } catch { throw new TenantError('INVALID_INPUT'); }
}
