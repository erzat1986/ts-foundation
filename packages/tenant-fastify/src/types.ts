import type { TenantApiExecutor, TenantApiHandlerMap, TenantApiInvocation, TenantApiOperationHandler, TenantApiOperationId } from '@ts-foundation/tenant-contracts';
import type { TrustedTenantContext } from '@ts-foundation/tenant-runtime-node';

export interface TenantFastifyRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body?: unknown;
}

export interface TenantFastifyIdentityVerifier {
  /** 验证宿主凭据，并为每次请求签发新的可信上下文。 */
  verify(request: TenantFastifyRequest): Promise<TrustedTenantContext>;
}

/** 仅用于宿主凭据缺失、无效、过期或已撤销的明确拒绝。 */
export class TenantFastifyAuthenticationError extends Error {
  readonly code = 'UNAUTHENTICATED';
  constructor() {
    super('Host credential rejected');
    this.name = 'TenantFastifyAuthenticationError';
  }
}

export type TenantFastifyHandler<Id extends TenantApiOperationId = TenantApiOperationId> = TenantApiOperationHandler<Id, TrustedTenantContext>;
export type TenantFastifyHandlers = TenantApiHandlerMap<TrustedTenantContext>;

export interface TenantFastifyOptions {
  readonly identityVerifier: TenantFastifyIdentityVerifier;
  readonly handlers: TenantFastifyHandlers;
}

export type TenantFastifyExecutor = TenantApiExecutor<TrustedTenantContext>;
export type TenantFastifyInvocation = TenantApiInvocation<TrustedTenantContext>;
