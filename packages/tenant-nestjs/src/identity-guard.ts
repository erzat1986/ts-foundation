import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { TenantContext } from '@ts-foundation/tenant-core';
import type { TrustedTenantContext } from '@ts-foundation/tenant-runtime-node';
import type { TenantNestRuntimeOptions, TenantNestRequest } from './types.js';
import { TenantHostAuthenticationError } from './types.js';
import { TENANT_NEST_ACTOR, TENANT_NEST_OPTIONS, TENANT_NEST_REQUEST_ID } from './tokens.js';
import { withNormalizedNestHeaders } from './header-normalization.js';

@Injectable()
export class TenantApiIdentityGuard implements CanActivate {
  constructor(@Inject(TENANT_NEST_OPTIONS) private readonly options: TenantNestRuntimeOptions) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<TenantNestRequest>();
    const verifiedRequest = withNormalizedNestHeaders(request);
    const supplied = verifiedRequest.headers['x-request-id'];
    const candidate = typeof supplied === 'string' ? supplied : undefined;
    request[TENANT_NEST_REQUEST_ID] = candidate && /^[A-Za-z0-9._:-]{1,128}$/.test(candidate) ? candidate : randomUUID();

    let actor: TrustedTenantContext;
    try {
      actor = await this.options.identityVerifier.verify(verifiedRequest);
    } catch (error) {
      if (error instanceof TenantHostAuthenticationError) throw new TenantNestIdentityError('UNAUTHENTICATED');
      throw error;
    }
    if (!isTrustedTenantContext(actor)) throw new TenantNestIdentityError('UNTRUSTED_CONTEXT');
    try {
      // 保留TenantContextFactory登记在WeakSet中的对象身份，复制会破坏可信标记。
      assertTrustedContext(actor);
    } catch {
      throw new TenantNestIdentityError('UNTRUSTED_CONTEXT');
    }
    request[TENANT_NEST_ACTOR] = actor;
    return true;
  }
}

function isTrustedTenantContext(value: TenantContext): boolean {
  return isCanonicalIdentityId(value?.subjectId)
    && isCanonicalIdentityId(value.sessionRef)
    && Number.isSafeInteger(value.identityVersion) && value.identityVersion > 0
    && typeof value.verifiedAt === 'string' && Number.isFinite(Date.parse(value.verifiedAt))
    && (value.selectedTenantId === null || isCanonicalIdentityId(value.selectedTenantId));
}

function isCanonicalIdentityId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}

export class TenantNestIdentityError extends Error {
  constructor(readonly code: 'UNAUTHENTICATED' | 'UNTRUSTED_CONTEXT') {
    super(code);
    this.name = 'TenantNestIdentityError';
  }
}
