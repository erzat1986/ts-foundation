import type { IdentityRevalidator, SecurityChangeCoordinator, SecurityChangeResult, SecurityChangeTarget, TenantContext, TransactionScope } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgSecurityBarrier, type SecurityTarget } from './security-barrier.js';
import { createTransactionScope } from './transaction-scope.js';
import type { TransactionQuery } from './tenant-repository.js';
import type { TenantLifecycleTransactionScope } from '@ts-foundation/tenant-core';
import { createTenantLifecycleTransactionScope } from './transaction-scope.js';

export class PgSecurityChangeCoordinator implements SecurityChangeCoordinator {
  private readonly barrier: PgSecurityBarrier;
  constructor(private readonly pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    this.barrier = new PgSecurityBarrier(pool, options);
    this.identityRevalidator = options.identityRevalidator;
  }
  private readonly identityRevalidator: IdentityRevalidator | undefined;

  /** 生命周期排空事务把intent ID与清理workflow原子绑定，锁超时后只恢复同一intent。 */
  async runTenantPurge<T>(actor: TenantContext, targetId: string, expectedVersion: number,
    authorize: (tx: TenantLifecycleTransactionScope) => Promise<void>,
    mutate: (tx: TenantLifecycleTransactionScope, intentId: string) => Promise<T>,
    bindIntent: (tx: TenantLifecycleTransactionScope, intentId: string) => Promise<void>): Promise<SecurityChangeResult<T>> {
    const target = { kind: 'TENANT' as const, targetId, expectedVersion };
    const ticket = await this.barrier.prepare(actor, target,
      (query, persisted) => {
        if (persisted.kind !== 'TENANT') throw new TenantError('INVALID_INPUT');
        return authorize(createTenantLifecycleTransactionScope(query, this.identityRevalidator));
      },
      async (query, _persisted, intentId) => bindIntent(createTenantLifecycleTransactionScope(query, this.identityRevalidator), intentId),
      'TENANT_PURGE');
    let value: T | undefined;
    const status = await this.barrier.finish(actor, ticket.id,
      (query, persisted) => {
        if (persisted.kind !== 'TENANT') throw new TenantError('INVALID_INPUT');
        return authorize(createTenantLifecycleTransactionScope(query, this.identityRevalidator));
      },
      async (query, persisted, intentId) => {
        if (persisted.kind !== 'TENANT') throw new TenantError('INVALID_INPUT');
        value = await mutate(createTenantLifecycleTransactionScope(query, this.identityRevalidator), intentId);
      }, 'TENANT');
    return { intentId: ticket.id, status, ...(value === undefined ? {} : { value }) };
  }

  /** 重新授权后恢复已持久绑定的排空意图，不创建第二条intent。 */
  async resumeTenantPurge<T>(actor: TenantContext, intentId: string,
    authorize: (tx: TenantLifecycleTransactionScope) => Promise<void>,
    mutate: (tx: TenantLifecycleTransactionScope, intentId: string) => Promise<T>): Promise<SecurityChangeResult<T>> {
    let value: T | undefined;
    const status = await this.barrier.finish(actor, intentId,
      (query, persisted) => {
        if (persisted.kind !== 'TENANT' || persisted.intentOperation !== 'TENANT_PURGE') throw new TenantError('INVALID_INPUT');
        return authorize(createTenantLifecycleTransactionScope(query, this.identityRevalidator));
      },
      async (query, persisted, currentIntentId) => {
        if (persisted.kind !== 'TENANT' || persisted.intentOperation !== 'TENANT_PURGE') throw new TenantError('INVALID_INPUT');
        value = await mutate(createTenantLifecycleTransactionScope(query, this.identityRevalidator), currentIntentId);
      }, 'TENANT');
    return { intentId, status, ...(value === undefined ? {} : { value }) };
  }

  async run<Target extends SecurityChangeTarget, T>(actor: TenantContext, target: Target,
    authorize: (tx: TransactionScope, target: Target) => Promise<void>,
    mutate: (tx: TransactionScope, target: Target) => Promise<T>): Promise<SecurityChangeResult<T>> {
    const persistMoveCommand = target.kind === 'TENANT' && target.moveCommand ? async (query: TransactionQuery, persisted: SecurityTarget, intentId: string) => {
      if (persisted.kind !== 'TENANT') throw new TenantError('INVALID_INPUT');
      const command = target.moveCommand!;
      await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,evaluated_at,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [
        intentId, command.sourceParentId, command.newParentId, command.planHash, target.expectedVersion, command.targetVersion,
        command.treeVersion, command.evaluatedAt, JSON.stringify(command.grantVersions), JSON.stringify(command.addedDelta), JSON.stringify(command.removedDelta),
      ]);
    } : undefined;
    const persistGrantPatch = target.kind === 'GRANT' && target.patch ? async (query: TransactionQuery, persisted: SecurityTarget, intentId: string) => {
      if (persisted.kind !== 'GRANT') throw new TenantError('INVALID_INPUT');
      const patch = target.patch!;
      await query('INSERT INTO foundation.grant_patch_intent(intent_id,source_tenant_id,target_tenant_id,subject_id,resource,actions,include_descendants,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [
        intentId,patch.sourceTenantId,patch.targetTenantId,patch.subjectId,patch.resource,patch.actions,patch.includeDescendants,patch.expiresAt,
      ]);
    } : undefined;
    const persistMembershipPatch = target.kind === 'MEMBERSHIP' && target.patch ? async (query: TransactionQuery, persisted: SecurityTarget, intentId: string) => {
      if (persisted.kind !== 'MEMBERSHIP') throw new TenantError('INVALID_INPUT');
      const patch=target.patch!;
      await query(`INSERT INTO foundation.membership_patch_intent(intent_id,source_state,destination_subject_id,destination_expected_version,destination_state,requested_state)
        VALUES($1,$2,$3,$4,$5,$6)`,[intentId,patch.sourceState,patch.destinationSubjectId,patch.destinationExpectedVersion,patch.destinationState,patch.requestedState]);
    } : undefined;
    const persistIntent = persistMoveCommand ?? persistGrantPatch ?? persistMembershipPatch;
    const ticket = await this.barrier.prepare(actor,target,
      (query,persisted) => authorize(this.scope(query),this.target<Target>(persisted,target.kind)),persistIntent);
    const result = await this.finish(actor,ticket.id,target.kind,authorize,mutate);
    return {...result,...(ticket.requestId ? {requestId:ticket.requestId} : {})};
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
      async (query, persisted) => { value = await mutate(this.scope(query), this.target<Target>(persisted, kind)); }, kind);
    return { intentId, status, ...(value === undefined ? {} : { value }) };
  }

  private target<Target extends SecurityChangeTarget>(target: SecurityTarget, kind: Target['kind']): Target {
    if (target.kind !== kind) throw new TenantError('INVALID_INPUT');
    if (target.kind === 'MEMBERSHIP') {
      if (!target.subjectId) throw new TenantError('INVALID_INPUT');
      return { kind: target.kind, targetId: target.targetId, subjectId: target.subjectId, expectedVersion: target.expectedVersion,
        ...(target.requestId ? { requestId: target.requestId } : {}),
        ...(target.intentOperation === 'MEMBERSHIP_PATCH' ? {intentOperation:target.intentOperation} : {}),
        ...(target.patch ? {patch:target.patch} : {}) } as Target;
    }
    if (target.kind === 'SUBJECT') return { kind: target.kind, targetId: target.targetId, expectedVersion: target.expectedVersion } as Target;
    if (target.kind === 'SESSION') return { kind: target.kind, targetId: target.targetId, expectedVersion: target.expectedVersion } as Target;
    if (target.kind === 'GRANT') return { kind: target.kind, targetId: target.targetId, expectedVersion: target.expectedVersion,
      ...(target.requestId ? { requestId: target.requestId } : {}),
      ...(target.intentOperation === 'GRANT_PATCH' ? { intentOperation: target.intentOperation } : {}),
      ...(target.patch ? { patch: target.patch } : {}) } as Target;
    if (target.kind === 'TENANT') return { kind: target.kind, targetId: target.targetId, expectedVersion: target.expectedVersion,
      ...(target.intentState ? { intentState: target.intentState } : {}),
      ...(target.intentOperation ? { intentOperation: target.intentOperation } : {}),
      ...(target.moveCommand ? { moveCommand: target.moveCommand } : {}) } as Target;
    throw new TenantError('INVALID_INPUT');
  }

  private scope(query: TransactionQuery): TransactionScope {
    return createTransactionScope(query, this.identityRevalidator);
  }
}
