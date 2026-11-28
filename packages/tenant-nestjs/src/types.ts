import type { Tenant, VerifiedIdentity } from '@ts-foundation/tenant-core';
import type { TrustedTenantContext } from '@ts-foundation/tenant-runtime-node';
import type { TenantApiExecutor, TenantApiHandlerMap, TenantApiOperationId, TenantApiOperationHandler } from '@ts-foundation/tenant-contracts';
import type { TENANT_NEST_ACTOR as TENANT_ACTOR, TENANT_NEST_REQUEST_ID as TENANT_REQUEST_ID } from './tokens.js';

export interface TenantNestRequest {
  readonly method: string;
  readonly originalUrl?: string;
  readonly url?: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** Original Node header pairs, used to detect duplicates combined by the adapter. */
  readonly rawHeaders?: readonly string[];
  readonly body?: unknown;
  [TENANT_ACTOR]?: TrustedTenantContext;
  [TENANT_REQUEST_ID]?: string;
}

export interface TenantHostIdentityVerifier {
  /** Must verify the host credential and return a freshly minted trusted context on every request. */
  verify(request: TenantNestRequest): Promise<TrustedTenantContext>;
}

/** Separate pre-tenant identity proof for the one-time platform bootstrap path. */
export interface TenantBootstrapIdentityVerifier {
  verify(request: TenantNestRequest): Promise<VerifiedIdentity>;
}

export interface TenantBootstrapPort {
  bootstrapOnce(identity: VerifiedIdentity, rootName: string): Promise<Tenant>;
}

export interface TenantNestBootstrapOptions {
  readonly identityVerifier: TenantBootstrapIdentityVerifier;
  readonly service: TenantBootstrapPort;
}

/** Throw only when the supplied credential is absent, invalid, expired, or revoked. */
export class TenantHostAuthenticationError extends Error {
  constructor() {
    super('Host credential rejected');
    this.name = 'TenantHostAuthenticationError';
  }
}

export interface TenantNestOptions {
  readonly identityVerifier: TenantHostIdentityVerifier;
  /** Compile-time exhaustive binding: every public operation must use a real application facade. */
  readonly handlers: TenantApiHandlers;
  /** Optional host-only one-time initializer; it is not part of the stable 55-operation HTTP contract. */
  readonly bootstrap?: TenantNestBootstrapOptions;
}

export type TenantApiHandler<Id extends TenantApiOperationId = TenantApiOperationId> = TenantApiOperationHandler<Id, TrustedTenantContext>;
export type TenantApiHandlers = TenantApiHandlerMap<TrustedTenantContext>;

export interface TenantNestRuntimeOptions extends TenantNestOptions {
  readonly execute: TenantApiExecutor<TrustedTenantContext>;
}
