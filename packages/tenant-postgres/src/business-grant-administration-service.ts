import { randomUUID } from 'node:crypto';
import type { AccessGrantPage, Clock, IdentityRevalidator, SecurityChangeResult, TenantContext } from '@ts-foundation/tenant-core';
import { BusinessGrantAdministrationService, TenantError } from '@ts-foundation/tenant-core';
import type { AccessGrant } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import { PgUnitOfWork } from './uow.js';
import { PgSecurityChangeCoordinator } from './security-change-coordinator.js';

export class PgAccessGrantAdministrationService {
  private readonly service: BusinessGrantAdministrationService;

  constructor(pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    if (!pool || typeof pool.connect !== 'function' || !options
      || options.lockTimeoutMs !== undefined && (!Number.isSafeInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 1)
      || options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function') throw new TenantError('INVALID_INPUT');
    const clock: Clock = { now: () => new Date().toISOString() };
    this.service = new BusinessGrantAdministrationService(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs),
      randomUUID, clock, new PgSecurityChangeCoordinator(pool, options));
  }

  revokeGrant(actor: TenantContext, grantId: string,
    options?: { readonly expectedVersion: number; readonly targetTenantId: string; readonly requestId?: string }): Promise<SecurityChangeResult<AccessGrant>> {
    assertTrustedContext(actor);
    return this.service.revokeGrant(actor, grantId, options);
  }

  listTenantGrants(actor: TenantContext, tenantId: string, limit = 20, cursor?: string): Promise<AccessGrantPage> {
    assertTrustedContext(actor);
    return this.service.listTenantGrants(actor, tenantId, limit, cursor);
  }

  resumeRevokeGrant(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<AccessGrant>> {
    assertTrustedContext(actor);
    return this.service.resumeRevokeGrant(actor, intentId);
  }
}
