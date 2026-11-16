import { randomUUID } from 'node:crypto';
import type { IdentityRevalidator, SecurityChangeResult, TenantContext } from '@ts-foundation/tenant-core';
import { SubjectAdministrationService } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgSecurityChangeCoordinator } from './security-change-coordinator.js';
import { PgUnitOfWork } from './uow.js';

/** 固定PG身份管理门面；所有停用都需要可信操作者并经过安全屏障。 */
export class PgIdentityAdministrationService {
  private readonly service: SubjectAdministrationService;

  constructor(pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    const unitOfWork = new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs);
    const securityChanges = new PgSecurityChangeCoordinator(pool, options);
    const clock = { now: () => new Date().toISOString() };
    this.service = new SubjectAdministrationService(unitOfWork, randomUUID, clock, securityChanges);
  }

  disableSubject(actor: TenantContext, subjectId: string): Promise<SecurityChangeResult<void>> {
    return this.service.disableSubject(actor, subjectId);
  }

  resumeDisableSubject(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<void>> {
    return this.service.resumeDisableSubject(actor, intentId);
  }

  revokeSession(actor: TenantContext, sessionRef: string): Promise<SecurityChangeResult<void>> {
    return this.service.revokeSession(actor, sessionRef);
  }

  resumeRevokeSession(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<void>> {
    return this.service.resumeRevokeSession(actor, intentId);
  }
}
