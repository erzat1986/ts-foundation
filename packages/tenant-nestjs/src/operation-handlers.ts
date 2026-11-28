import { tenantApiOperations, type TenantApiExecutor } from '@ts-foundation/tenant-contracts';
import type { TrustedTenantContext } from '@ts-foundation/tenant-runtime-node';
import type { TenantApiHandlers } from './types.js';

/** Build one dispatcher from the exhaustive, operation-ID keyed host facade bindings. */
export function createTenantApiExecutor(handlers: TenantApiHandlers): TenantApiExecutor<TrustedTenantContext> {
  for (const operation of tenantApiOperations) {
    if (!Object.hasOwn(handlers, operation.operationId) || typeof handlers[operation.operationId as keyof TenantApiHandlers] !== 'function') {
      throw new TypeError(`Missing API handler: ${operation.operationId}`);
    }
  }
  return invocation => handlers[invocation.operationId](invocation as never);
}
