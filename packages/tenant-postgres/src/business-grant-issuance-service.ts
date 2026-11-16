import { randomUUID } from 'node:crypto';
import type { Clock, GrantAuthorityPolicy, IdentityRevalidator, IssueBusinessGrantCommand, TenantContext } from '@ts-foundation/tenant-core';
import { BusinessGrantIssuanceService, TenantError } from '@ts-foundation/tenant-core';
import type { AccessGrant } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import { PgUnitOfWork } from './uow.js';

export interface PgAccessGrantIssuanceOptions {
  readonly grantAuthorityPolicy: GrantAuthorityPolicy;
  readonly lockTimeoutMs?: number;
  readonly identityRevalidator?: IdentityRevalidator;
}

export class PgAccessGrantIssuanceService {
  private readonly service: BusinessGrantIssuanceService;

  constructor(pool: Pool, options: PgAccessGrantIssuanceOptions) {
    if (!options?.grantAuthorityPolicy || typeof options.grantAuthorityPolicy.grantAuthority !== 'function') throw new TenantError('INVALID_INPUT');
    const clock: Clock = { now: () => new Date().toISOString() };
    this.service = new BusinessGrantIssuanceService(new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs), randomUUID, clock, options.grantAuthorityPolicy);
  }

  issueGrant(actor: TenantContext, command: IssueBusinessGrantCommand): Promise<AccessGrant> {
    assertTrustedContext(actor);
    return this.service.issueGrant(actor, command);
  }
}
