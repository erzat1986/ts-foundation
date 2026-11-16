import type { IdentityRevalidator, SecurityChangeCoordinator, SecurityChangeResult, SecurityChangeTarget, TenantContext, TransactionScope } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgSecurityBarrier, type SecurityTarget } from './security-barrier.js';
import { createTransactionScope } from './transaction-scope.js';
import type { TransactionQuery } from './tenant-repository.js';

export class PgSecurityChangeCoordinator implements SecurityChangeCoordinator {
  private readonly barrier: PgSecurityBarrier;
  constructor(private readonly pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    this.barrier = new PgSecurityBarrier(pool, options);
    this.identityRevalidator = options.identityRevalidator;
  }
  private readonly identityRevalidator: IdentityRevalidator | undefined;

  async run<Target extends SecurityChangeTarget, T>(actor: TenantContext, target: Target,
    authorize: (tx: TransactionScope, target: Target) => Promise<void>,
    mutate: (tx: TransactionScope, target: Target) => Promise<T>): Promise<SecurityChangeResult<T>> {
    const ticket = await this.barrier.prepare(actor, target, (query, persisted) => authorize(this.scope(query), this.target<Target>(persisted, target.kind)));
    return this.finish(actor, ticket.id, target.kind, authorize, mutate);
  }

  async resume<Target extends SecurityChangeTarget, T>(actor: TenantContext, intentId: string, kind: Target['kind'],
    authorize: (tx: TransactionScope, target: Target) => Promise<void>,
    mutate: (tx: TransactionScope, target: Target) => Promise<T>): Promise<SecurityChangeResult<T>> {
    return this.finish(actor, intentId, kind, authorize, mutate);
  }

  private async finish<Target extends SecurityChangeTarget, T>(actor: TenantContext, intentId: string, kind: Target['kind'],
    authorize: (tx: TransactionScope, target: Target) => Promise<void>,
    mutate: (tx: TransactionScope, target: Target) => Promise<T>): Promise<SecurityChangeResult<T>> {
    let value: T | undefined;
    const status = await this.barrier.finish(actor, intentId,
      (query, persisted) => authorize(this.scope(query), this.target<Target>(persisted, kind)),
      async (query, persisted) => { value = await mutate(this.scope(query), this.target<Target>(persisted, kind)); });
    return { intentId, status, ...(value === undefined ? {} : { value }) };
  }

  private target<Target extends SecurityChangeTarget>(target: SecurityTarget, kind: Target['kind']): Target {
    if (target.kind !== kind) throw new TenantError('INVALID_INPUT');
    if (target.kind === 'MEMBERSHIP') {
      if (!target.subjectId) throw new TenantError('INVALID_INPUT');
      return { kind: target.kind, targetId: target.targetId, subjectId: target.subjectId, expectedVersion: target.expectedVersion } as Target;
    }
    if (target.kind === 'SUBJECT') return { kind: target.kind, targetId: target.targetId, expectedVersion: target.expectedVersion } as Target;
    if (target.kind === 'SESSION') return { kind: target.kind, targetId: target.targetId, expectedVersion: target.expectedVersion } as Target;
    if (target.kind === 'GRANT') return { kind: target.kind, targetId: target.targetId, expectedVersion: target.expectedVersion } as Target;
    throw new TenantError('INVALID_INPUT');
  }

  private scope(query: TransactionQuery): TransactionScope {
    return createTransactionScope(query, this.identityRevalidator);
  }
}
