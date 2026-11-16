export type TenantErrorCode = 'INVALID_INPUT' | 'NOT_FOUND' | 'FORBIDDEN' | 'VERSION_CONFLICT' | 'RETRYABLE_CONFLICT' | 'ROUTE_NOT_CONFIGURED' | 'UNKNOWN_EFFECT';
export interface TenantFailure {
  readonly code: TenantErrorCode;
  readonly requestId: string;
  readonly retryable: boolean;
}
