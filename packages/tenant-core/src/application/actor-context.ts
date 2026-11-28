import { TenantError } from '../model/error.js';
import type { TenantContext } from '../model/identity.js';

/** 在任何异步边界前复制可信身份字段，避免调用方事后改写授权主体。 */
export function snapshotActorContext(value: unknown): TenantContext {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const fields = ['subjectId', 'sessionRef', 'identityVersion', 'verifiedAt', 'selectedTenantId'] as const;
    const snapshot: Record<string, unknown> = {};
    for (const field of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error();
      snapshot[field] = descriptor.value;
    }
    // 已冻结的宿主上下文可能带有运行时可信标记，保留对象身份以便下游适配器继续验证。
    if (Object.isFrozen(value)) return value as TenantContext;
    return Object.freeze(snapshot) as unknown as TenantContext;
  } catch {
    throw new TenantError('INVALID_INPUT');
  }
}
