import { Inject, Injectable } from '@nestjs/common';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Tenant, VerifiedIdentity } from '@ts-foundation/tenant-core';
import { TENANT_NEST_OPTIONS } from './tokens.js';
import { TenantHostAuthenticationError } from './types.js';
import type { TenantNestRequest, TenantNestRuntimeOptions } from './types.js';
import { withNormalizedNestHeaders } from './header-normalization.js';

/** Host-only bootstrap hook; the host defines the route and credential policy. */
@Injectable()
export class TenantNestBootstrapService {
  constructor(@Inject(TENANT_NEST_OPTIONS) private readonly options: TenantNestRuntimeOptions) {}

  async bootstrapOnce(request: TenantNestRequest, input: unknown): Promise<Tenant> {
    const bootstrap = this.options.bootstrap;
    if (!bootstrap) throw new TenantError('NOT_FOUND');
    if (!isRootNameInput(input)) throw new TenantError('INVALID_INPUT');

    // Bootstrap uses a separate host proof because no tenant context exists yet.
    let identity: VerifiedIdentity;
    try {
      identity = await bootstrap.identityVerifier.verify(withNormalizedNestHeaders(request));
    } catch (error) {
      if (error instanceof TenantHostAuthenticationError) throw new TenantError('UNAUTHENTICATED');
      throw error;
    }
    if (!isVerifiedIdentity(identity)) throw new TenantError('UNAUTHENTICATED');
    return bootstrap.service.bootstrapOnce(identity, input.rootName.trim());
  }
}

function isRootNameInput(value: unknown): value is { readonly rootName: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 1 && Object.hasOwn(record, 'rootName')
    && typeof record.rootName === 'string' && record.rootName.trim().length > 0 && record.rootName.trim().length <= 200;
}

function isVerifiedIdentity(value: VerifiedIdentity): value is VerifiedIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as unknown as Record<string, unknown>;
  return typeof record.subjectId === 'string' && record.subjectId.trim().length > 0
    && typeof record.sessionRef === 'string' && record.sessionRef.trim().length > 0
    && Number.isSafeInteger(record.identityVersion) && Number(record.identityVersion) > 0
    && typeof record.verifiedAt === 'string' && Number.isFinite(Date.parse(record.verifiedAt));
}
