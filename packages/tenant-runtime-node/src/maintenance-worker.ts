import { TenantError } from '@ts-foundation/tenant-core';
import type { TenantContext, TenantPurgeLease } from '@ts-foundation/tenant-core';
import { assertTrustedContext, type TrustedTenantContext } from './context.js';
import { isIdentifier } from './identifier.js';

export type TenantPurgeMaintenanceAction = 'CLAIM' | 'RESUME_UNKNOWN' | 'RETRY_FAILED' | 'RESUME_BLOCKED_AUTH';
export type TenantPurgeMaintenanceOutcome = 'NOT_CLAIMED' | 'STEP_COMPLETED' | 'UNKNOWN' | 'FAILED' | 'COMPLETE';

/** 单次调用获取新鲜可信主体、重新授权并最多推进一个持久化step。 */
export interface TenantPurgeMaintenanceService {
  claimPurge(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null>;
  resumeUnknownPurge(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null>;
  retryFailedPurge(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null>;
  resumeBlockedPurge(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null>;
  runOnePurgeStep(actor: TenantContext, lease: TenantPurgeLease): Promise<Exclude<TenantPurgeMaintenanceOutcome, 'NOT_CLAIMED'>>;
}

export interface TenantPurgeMaintenanceWorkerOptions {
  /** 每次调用都重新取宿主可信身份；不得缓存或自行构造TenantContext。 */
  readonly getFreshActor: () => Promise<TrustedTenantContext>;
  readonly service: TenantPurgeMaintenanceService;
  readonly owner: string;
  readonly leaseMs: number;
}

export class TenantPurgeMaintenanceWorker {
  constructor(private readonly options: TenantPurgeMaintenanceWorkerOptions) {
    if (!options || typeof options.getFreshActor !== 'function' || !options.service
      || typeof options.service.runOnePurgeStep !== 'function' || typeof options.service.claimPurge !== 'function'
      || typeof options.service.resumeUnknownPurge !== 'function' || typeof options.service.retryFailedPurge !== 'function'
      || typeof options.service.resumeBlockedPurge !== 'function') {
      throw new TenantError('INVALID_INPUT');
    }
    if (!isIdentifier(options.owner) || !Number.isSafeInteger(options.leaseMs)
      || options.leaseMs < 1 || options.leaseMs > 86_400_000) {
      throw new TenantError('INVALID_LEASE');
    }
  }

  async runOne(workflowId: string, action: TenantPurgeMaintenanceAction = 'CLAIM'): Promise<TenantPurgeMaintenanceOutcome> {
    if (!isIdentifier(workflowId) || !['CLAIM','RESUME_UNKNOWN','RETRY_FAILED','RESUME_BLOCKED_AUTH'].includes(action)) {
      throw new TenantError('INVALID_INPUT');
    }
    const actor = await this.options.getFreshActor();
    assertTrustedContext(actor);
    const lease = await this.acquire(actor,workflowId,action);
    if (!lease) return 'NOT_CLAIMED';
    if (!isValidLease(lease) || lease.id !== workflowId || lease.owner !== this.options.owner) {
      throw new TenantError('INVALID_LEASE');
    }
    return this.options.service.runOnePurgeStep(actor,lease);
  }

  private acquire(actor: TrustedTenantContext, workflowId: string, action: TenantPurgeMaintenanceAction) {
    const { service, owner, leaseMs } = this.options;
    if (action === 'RESUME_UNKNOWN') return service.resumeUnknownPurge(actor,workflowId,owner,leaseMs);
    if (action === 'RETRY_FAILED') return service.retryFailedPurge(actor,workflowId,owner,leaseMs);
    if (action === 'RESUME_BLOCKED_AUTH') return service.resumeBlockedPurge(actor,workflowId,owner,leaseMs);
    return service.claimPurge(actor,workflowId,owner,leaseMs);
  }
}

function isValidLease(value: unknown): value is TenantPurgeLease {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const lease = value as Partial<TenantPurgeLease>;
  return isIdentifier(lease.id) && isIdentifier(lease.owner)
    && Number.isSafeInteger(lease.attempt) && Number(lease.attempt) > 0;
}

\n