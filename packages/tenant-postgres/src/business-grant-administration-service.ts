import { randomUUID } from 'node:crypto';
import type { Clock, IdentityRevalidator, SecurityChangeResult, TenantContext } from '@ts-foundation/tenant-core';
import { BusinessGrantAdministrationService } from '@ts-foundation/tenant-core';
import type { AccessGrant } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgUnitOfWork } from './uow.js';
import { PgSecurityChangeCoordinator } from './security-change-coordinator.js';

export class PgAccessGrantAdministrationService {
  private readonly service: BusinessGrantAdministrationService;

  constructor(pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    const clock: Clock = { now: () => new Date().toISOString() };
    this.service = new BusinessGrantAdministrationService(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs),
      randomUUID, clock, new PgSecurityChangeCoordinator(pool, options));
  }

  revokeGrant(actor: TenantContext, grantId: string): Promise<SecurityChangeResult<AccessGrant>> {
    return this.service.revokeGrant(actor, grantId);
  }

  resumeRevokeGrant(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<AccessGrant>> {
    return this.service.resumeRevokeGrant(actor, intentId);
  }
}
