import { randomUUID } from 'node:crypto';
import type { Clock, GrantAuthorityPolicy, IdentityRevalidator, IssueBusinessGrantCommand, IssueBusinessGrantRequestOptions, PatchBusinessGrantCommand, SecurityChangeResult, TenantContext } from '@ts-foundation/tenant-core';
import { BusinessGrantIssuanceService, BusinessGrantPatchService, TenantError } from '@ts-foundation/tenant-core';
import type { AccessGrant } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import { PgUnitOfWork } from './uow.js';
import { PgSecurityChangeCoordinator } from './security-change-coordinator.js';

export interface PgAccessGrantIssuanceOptions {
  readonly grantAuthorityPolicy: GrantAuthorityPolicy;
  readonly lockTimeoutMs?: number;
  readonly identityRevalidator?: IdentityRevalidator;
}

export class PgAccessGrantIssuanceService {
  private readonly service: BusinessGrantIssuanceService;
  private readonly patchService: BusinessGrantPatchService;

  constructor(pool: Pool, options: PgAccessGrantIssuanceOptions) {
    if (!pool || typeof pool.connect !== 'function' || !options?.grantAuthorityPolicy
      || typeof options.grantAuthorityPolicy.grantAuthority !== 'function'
      || options.lockTimeoutMs !== undefined && (!Number.isSafeInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 1)
      || options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function') throw new TenantError('INVALID_INPUT');
    const clock: Clock = { now: () => new Date().toISOString() };
    this.service = new BusinessGrantIssuanceService(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs), randomUUID, clock, options.grantAuthorityPolicy);
    this.patchService = new BusinessGrantPatchService(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs),
      randomUUID,clock,new PgSecurityChangeCoordinator(pool,options),options.grantAuthorityPolicy);
  }

  issueGrant(actor: TenantContext, command: IssueBusinessGrantCommand, options?: IssueBusinessGrantRequestOptions): Promise<AccessGrant> {
    assertTrustedContext(actor);
    return this.service.issueGrant(actor, command, options);
  }

  patchGrant(actor: TenantContext, grantId: string, command: PatchBusinessGrantCommand): Promise<SecurityChangeResult<AccessGrant>> {
    assertTrustedContext(actor);
    return this.patchService.patchGrant(actor,grantId,command);
  }

  resumePatchGrant(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<AccessGrant>> {
    assertTrustedContext(actor);
    return this.patchService.resumePatchGrant(actor,intentId);
  }
}
