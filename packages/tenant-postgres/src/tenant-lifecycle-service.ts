import { randomUUID } from 'node:crypto';
import { TenantError, TenantLifecycleService, TenantPurgeWorkflowWorker } from '@ts-foundation/tenant-core';
import type { Clock, ConfirmPurgeOptions, IdentityRevalidator, TenantArchiveRetentionPolicy, TenantContext, TenantLifecycleIdempotencyInput, TenantPurgeLease, TenantPurgeModuleHook, TenantPurgeProviders } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgSecurityChangeCoordinator } from './security-change-coordinator.js';
import { PgTenantPurgeStarter } from './tenant-purge-starter.js';
import { PgTenantPurgeWorkflowRepository } from './tenant-purge-workflow-repository.js';
import { PgUnitOfWork } from './uow.js';

export interface PgTenantLifecycleServiceOptions {
  readonly retention: TenantArchiveRetentionPolicy;
  readonly providers: TenantPurgeProviders;
  readonly clock: Clock;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly lockTimeoutMs?: number;
  readonly confirmationTtlMs?: number;
  readonly moduleHooks?: readonly TenantPurgeModuleHook[];
}

/** PG宿主适配入口：Core规则、双确认、安全屏障与固定逐步worker共享同一持久边界。 */
export class PgTenantLifecycleService {
  private readonly lifecycle: TenantLifecycleService;
  private readonly execution: PgTenantPurgeWorkflowRepository;
  private readonly worker: TenantPurgeWorkflowWorker;

  constructor(pool: Pool, options: PgTenantLifecycleServiceOptions) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function' || !options ||
        typeof options.clock?.now !== 'function' || typeof options.retention?.getRetentionMs !== 'function' ||
        options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function' ||
        !validPurgeProviders(options.providers)) throw new TenantError('INVALID_INPUT');
    const uow = new PgUnitOfWork(pool,options.identityRevalidator,options.lockTimeoutMs);
    const security = new PgSecurityChangeCoordinator(pool,{
      ...(options.identityRevalidator ? { identityRevalidator: options.identityRevalidator } : {}),
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    });
    const starter = new PgTenantPurgeStarter(uow,security,options.clock);
    this.lifecycle = new TenantLifecycleService({ uow: { transaction: work => uow.tenantLifecycleTransaction(work) }, retention: options.retention, purgeStarter: starter,
      clock: options.clock, nextId: randomUUID,
      ...(options.confirmationTtlMs === undefined ? {} : { confirmationTtlMs: options.confirmationTtlMs }),
      ...(options.moduleHooks === undefined ? {} : { moduleHooks: options.moduleHooks }) });
    this.execution = new PgTenantPurgeWorkflowRepository(pool,options.identityRevalidator);
    this.worker = new TenantPurgeWorkflowWorker({ repository: this.execution, providers: options.providers });
  }

  archive(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string, idempotency?: TenantLifecycleIdempotencyInput) {
    return this.lifecycle.archive(actor,tenantId,expectedVersion,requestId,idempotency);
  }
  restore(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string, idempotency?: TenantLifecycleIdempotencyInput) {
    return this.lifecycle.restore(actor,tenantId,expectedVersion,requestId,idempotency);
  }
  activate(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string, idempotency?: TenantLifecycleIdempotencyInput) {
    return this.lifecycle.activate(actor,tenantId,expectedVersion,requestId,idempotency);
  }
  deactivate(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string, idempotency?: TenantLifecycleIdempotencyInput) {
    return this.lifecycle.deactivate(actor,tenantId,expectedVersion,requestId,idempotency);
  }
  preparePurge(actor: TenantContext, tenantId: string, expectedVersion: number, requestId?: string, idempotency?: TenantLifecycleIdempotencyInput) {
    return this.lifecycle.preparePurge(actor,tenantId,expectedVersion,requestId,idempotency);
  }
  confirmPurge(actor: TenantContext, confirmationId: string, options: ConfirmPurgeOptions) {
    return this.lifecycle.confirmPurge(actor,confirmationId,options);
  }
  claimPurge(actor: TenantContext, workflowId: string, owner: string, leaseMs: number) {
    return this.execution.claim(actor,workflowId,owner,leaseMs);
  }
  runOnePurgeStep(actor: TenantContext, lease: TenantPurgeLease) { return this.worker.runOneStep(actor,lease); }
  resumeUnknownPurge(actor: TenantContext, workflowId: string, owner: string, leaseMs: number) {
    return this.execution.resumeUnknown(actor,workflowId,owner,leaseMs);
  }
  retryFailedPurge(actor: TenantContext, workflowId: string, owner: string, leaseMs: number) {
    return this.execution.retryFailed(actor,workflowId,owner,leaseMs);
  }
  resumeBlockedPurge(actor: TenantContext, workflowId: string, owner: string, leaseMs: number) {
    return this.execution.resumeBlockedAuth(actor,workflowId,owner,leaseMs);
  }
}

function validPurgeProviders(value: unknown): value is TenantPurgeProviders {
  if (!value || typeof value !== 'object') return false;
  const providers = value as TenantPurgeProviders;
  const hasMethods = (provider: unknown): boolean => typeof provider === 'object' && provider !== null &&
    typeof (provider as {lookup?:unknown}).lookup === 'function' && typeof (provider as {execute?:unknown}).execute === 'function';
  return typeof providers.dataProviderId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(providers.dataProviderId) &&
    typeof providers.secretProviderId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(providers.secretProviderId) &&
    hasMethods(providers.moduleHooks) && hasMethods(providers.dataCleanup) && hasMethods(providers.secretCleanup);
}
