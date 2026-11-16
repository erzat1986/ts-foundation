export type TenantErrorCode = 'INVALID_INPUT' | 'NOT_FOUND' | 'FORBIDDEN' | 'VERSION_CONFLICT' | 'RETRYABLE_CONFLICT' | 'ROUTE_NOT_CONFIGURED' | 'UNKNOWN_EFFECT' | 'INVALID_PARENT_STATE' | 'INVALID_TREE' | 'MAX_DEPTH' | 'TRANSACTION_CLOSED' | 'IDEMPOTENCY_CONFLICT' | 'LEASE_LOST' | 'INVALID_LEASE' | 'UNAUTHENTICATED' | 'ALREADY_INITIALIZED' | 'LAST_PLATFORM_OWNER' | 'UNTRUSTED_CONTEXT' | 'MISSING_CONTEXT' | 'SECURITY_PENDING' | 'TENANT_FROZEN';
export interface TenantFailure {
  readonly code: TenantErrorCode;
  readonly requestId: string;
  readonly retryable: boolean;
}
export class TenantError extends Error {
  readonly retryable: boolean;
  constructor(readonly code: TenantErrorCode) {
    super(code);
    this.name = 'TenantError';
    this.retryable = code === 'RETRYABLE_CONFLICT';
  }
  // 真实requestId由HTTP/任务入口提供；核心不虚构请求身份或泄漏stack。
  toFailure(requestId: string): TenantFailure {
    if (!requestId) throw new TypeError('requestId is required');
    return { code: this.code, requestId, retryable: this.retryable };
  }
}
