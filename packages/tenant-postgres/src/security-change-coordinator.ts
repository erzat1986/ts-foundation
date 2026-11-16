import type { IdentityRevalidator, SecurityChangeCoordinator, SecurityChangeResult, TenantContext, TransactionScope } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import type { MembershipSecurityTarget } from '@ts-foundation/tenant-core';
import { PgSecurityBarrier, type SecurityTarget } from './security-barrier.js';
import { createTransactionScope } from './transaction-scope.js';
import type { TransactionQuery } from './tenant-repository.js';

type Authorize = (tx: TransactionScope, target: MembershipSecurityTarget) => Promise<void>;
type Mutate<T> = (tx: TransactionScope, target: MembershipSecurityTarget) => Promise<T>;

export class PgSecurityChangeCoordinator implements SecurityChangeCoordinator {
  private readonly barrier: PgSecurityBarrier;
  constructor(private readonly pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    this.barrier = new PgSecurityBarrier(pool, options);
    this.identityRevalidator = options.identityRevalidator;
  }
  private readonly identityRevalidator: IdentityRevalidator | undefined;

  async run<T>(actor: TenantContext, target: MembershipSecurityTarget, authorize: Authorize, mutate: Mutate<T>): Promise<SecurityChangeResult<T>> {
    const ticket = await this.barrier.prepare(actor, target, (query, persisted) => authorize(this.scope(query), this.membershipTarget(persisted)));
    return this.finish(actor, ticket.id, authorize, mutate);
  }

  async resume<T>(actor: TenantContext, intentId: string, authorize: Authorize, mutate: Mutate<T>): Promise<SecurityChangeResult<T>> {
    return this.finish(actor, intentId, authorize, mutate);
  }

  private async finish<T>(actor: TenantContext, intentId: string, authorize: Authorize, mutate: Mutate<T>): Promise<SecurityChangeResult<T>> {
    let value: T | undefined;
    const status = await this.barrier.finish(actor, intentId,
      (query, persisted) => authorize(this.scope(query), this.membershipTarget(persisted)),
      async (query, persisted) => { value = await mutate(this.scope(query), this.membershipTarget(persisted)); });
    return { intentId, status, ...(value === undefined ? {} : { value }) };
  }

  private membershipTarget(target: SecurityTarget): MembershipSecurityTarget {
    if (target.kind !== 'MEMBERSHIP' || !target.subjectId) throw new TenantError('INVALID_INPUT');
    return { kind: target.kind, targetId: target.targetId, subjectId: target.subjectId, expectedVersion: target.expectedVersion };
  }

  private scope(query: TransactionQuery): TransactionScope {
    return createTransactionScope(query, this.identityRevalidator);
  }
}
