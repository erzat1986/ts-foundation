import { TenantError, type VerifiedIdentity } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgManagementPolicy, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import { TenantHostAuthenticationError } from '@ts-foundation/tenant-nestjs';
import type { TenantHostIdentityVerifier, TenantNestRequest } from '@ts-foundation/tenant-nestjs';
import type { Pool } from 'pg';

/** 示例使用 bearer session；宿主必须在每次请求中重新校验凭据和租户选择权限。 */
export function createExampleIdentity(pool: Pool): TenantHostIdentityVerifier {
  const sessions = new PgSessionIdentityAdapter(pool);
  const management = new PgManagementPolicy(pool);
  const contexts = new TenantContextFactory(sessions, {
    async assertCanSelect(identity: VerifiedIdentity, tenantId: string) {
      await management.checkManagement({ ...identity, selectedTenantId: tenantId }, tenantId, 'tenant:read');
    },
  });
  return {
    async verify(request: TenantNestRequest) {
      const authorization = singleHeader(request.headers, 'authorization');
      const tenantId = singleHeader(request.headers, 'x-tenant-id');
      const match = authorization && /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
      if (!match || !tenantId || tenantId.length > 128) throw new TenantHostAuthenticationError();
      try {
        return await contexts.create(match[1], tenantId);
      } catch (error) {
        if (error instanceof TenantError && error.code === 'FORBIDDEN') throw error;
        if (error instanceof TenantError && (error.code === 'UNAUTHENTICATED' || error.code === 'INVALID_INPUT')) {
          throw new TenantHostAuthenticationError();
        }
        throw error;
      }
    },
  };
}

function singleHeader(headers: TenantNestRequest['headers'], name: string): string | undefined {
  const values = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (values.length !== 1) return undefined;
  const value = values[0]?.[1];
  return typeof value === 'string' ? value : undefined;
}
