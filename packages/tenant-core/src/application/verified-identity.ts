import { TenantError } from '../model/error.js';
import type { VerifiedIdentity } from '../model/identity.js';

/** 在任何异步边界前复制身份字段，防止重验证期间调用方更换授权主体。 */
export function snapshotVerifiedIdentity(value: unknown): VerifiedIdentity {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const fields = ['subjectId', 'sessionRef', 'identityVersion', 'verifiedAt'] as const;
    const snapshot: Record<string, unknown> = {};
    for (const field of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor?.enumerable || !('value' in descriptor)) throw new Error();
      snapshot[field] = descriptor.value;
    }
    return Object.freeze(snapshot) as unknown as VerifiedIdentity;
  } catch {
    throw new TenantError('INVALID_INPUT');
  }
}
