import type { ManagementPolicy } from '../model/administration.js';
import type { TenantContext } from '../model/identity.js';
import type {
  CreateTenantPurgeWorkflow, PurgeConfirmation, PurgeRequestOutcome, TenantLifecycleRecord,
  TenantPurgeWorkflow, TenantPurgeLease, TenantPurgeStepReceipt, TenantPurgeModuleHook, TenantPurgeProviderResult,
  TenantPurgeDataTarget,
  TenantPurgeSecretTarget,
} from '../model/tenant-lifecycle.js';
import type { Tenant } from '../model/tenant.js';
import type { TenantRepository } from './index.js';
import type { AuditEntry, OutboxEntry } from './index.js';
import type { RequestIdempotencyRepository } from './idempotency.js';

export interface TenantLifecycleRepository extends RequestIdempotencyRepository {
  /** Locks the tenant state row and rejects changes while a migration freeze or mutable effect is unresolved. */
  assertStateChangeAllowed(tenantId: string): Promise<void>;
  getRecord(tenantId: string): Promise<TenantLifecycleRecord | null>;
  saveArchiveRecord(record: TenantLifecycleRecord, expectedVersion: number): Promise<void>;
  clearArchiveRecord(tenantId: string, expectedVersion: number): Promise<void>;
  assertRestoreReady(tenantId: string, expectedTenantVersion: number): Promise<void>;
  createConfirmation(confirmation: PurgeConfirmation): Promise<void>;
  getConfirmation(confirmationId: string): Promise<PurgeConfirmation | null>;
  consumeConfirmationAndCreateWorkflow(confirmationId: string, workflow: CreateTenantPurgeWorkflow): Promise<PurgeRequestOutcome>;
  getWorkflow(workflowId: string): Promise<TenantPurgeWorkflow | null>;
  bindSecurityIntent(workflowId: string, intentId: string): Promise<void>;
  startPurge(workflowId: string, tenantId: string, expectedTenantVersion: number, securityIntentId: string, startedAt: string): Promise<void>;
}

export interface TenantLifecycleTransactionScope {
  readonly tenants: Pick<TenantRepository, 'get' | 'updateVersioned' | 'lockTree' | 'listTreePage' | 'incrementTreeVersion'>;
  readonly lifecycle: TenantLifecycleRepository;
  readonly management: Pick<ManagementPolicy, 'checkManagement'>;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}

export interface TenantLifecycleUnitOfWork {
  transaction<T>(work: (scope: TenantLifecycleTransactionScope) => Promise<T>): Promise<T>;
}

/** 所有方法都必须重验授权主体、owner、attempt与数据库lease deadline。 */
export interface TenantPurgeExecutionRepository {
  claim(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null>;
  resumeUnknown(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null>;
  retryFailed(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null>;
  resumeBlockedAuth(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null>;
  loadForExecution(actor: TenantContext, lease: TenantPurgeLease): Promise<TenantPurgeWorkflow>;
  getDataCleanupTarget(actor: TenantContext, lease: TenantPurgeLease): Promise<TenantPurgeDataTarget>;
  getSecretCleanupTarget(actor: TenantContext, lease: TenantPurgeLease): Promise<TenantPurgeSecretTarget>;
  getReceipt(actor: TenantContext, lease: TenantPurgeLease, stepKey: string): Promise<TenantPurgeStepReceipt | null>;
  createReceipt(actor: TenantContext, lease: TenantPurgeLease, receipt: TenantPurgeStepReceipt): Promise<void>;
  /** 持久标记副作用即将发送；崩溃后只允许lookup该operationKey。 */
  beginEffect(actor: TenantContext, lease: TenantPurgeLease, stepKey: string, expectedWorkflowVersion: number,
    expectedReceiptVersion: number): Promise<TenantPurgeStepReceipt>;
  confirmAndAdvance(actor: TenantContext, lease: TenantPurgeLease, stepKey: string, expectedWorkflowVersion: number,
    expectedReceiptVersion: number, receiptReference: string, nextStep: TenantPurgeWorkflow['step'], nextCursor: number): Promise<void>;
  advanceStep(actor: TenantContext, lease: TenantPurgeLease, expectedWorkflowVersion: number,
    expectedStep: TenantPurgeWorkflow['step'], nextStep: TenantPurgeWorkflow['step'], nextCursor: number): Promise<void>;
  markEffect(actor: TenantContext, lease: TenantPurgeLease, expectedWorkflowVersion: number,
    expectedReceiptVersion: number, status: 'FAILED_NO_EFFECT' | 'UNKNOWN'): Promise<void>;
}

export interface TenantPurgeEffectProvider {
  /**
   * lookup/execute仅可作用于此workflow绑定的tenant和step；不得拼接SQL或接收任意库名。
   * 已发送过的operationKey只能通过lookup对账；只有持久receipt仍为PENDING时才会首次发送execute。
   */
  lookup(actor: TenantContext, workflow: TenantPurgeWorkflow, stepKey: string, operationKey: string,
    providerId: string, lease: TenantPurgeLease): Promise<TenantPurgeProviderResult>;
  execute(actor: TenantContext, workflow: TenantPurgeWorkflow, stepKey: string, operationKey: string,
    providerId: string, lease: TenantPurgeLease): Promise<Exclude<TenantPurgeProviderResult, { readonly status: 'NOT_FOUND' }>>;
}

/** 专用库释放必须携带PG根据终态provisioning receipt派生的CREATED_BY_JOB证据。 */
export interface TenantPurgeDataCleanupProvider {
  lookup(actor: TenantContext, workflow: TenantPurgeWorkflow, target: TenantPurgeDataTarget,
    stepKey: string, operationKey: string, providerId: string, lease: TenantPurgeLease): Promise<TenantPurgeProviderResult>;
  execute(actor: TenantContext, workflow: TenantPurgeWorkflow, target: TenantPurgeDataTarget,
    stepKey: string, operationKey: string, providerId: string, lease: TenantPurgeLease): Promise<Exclude<TenantPurgeProviderResult, { readonly status: 'NOT_FOUND' }>>;
}

/** Receives only the frozen tenant's opaque secret references needed for deletion/reconciliation. */
export interface TenantPurgeSecretCleanupProvider {
  lookup(actor: TenantContext, workflow: TenantPurgeWorkflow, stepKey: string, operationKey: string,
    providerId: string, lease: TenantPurgeLease, target: TenantPurgeSecretTarget): Promise<TenantPurgeProviderResult>;
  execute(actor: TenantContext, workflow: TenantPurgeWorkflow, stepKey: string, operationKey: string,
    providerId: string, lease: TenantPurgeLease, target: TenantPurgeSecretTarget): Promise<Exclude<TenantPurgeProviderResult, { readonly status: 'NOT_FOUND' }>>;
}

export interface TenantPurgeProviders {
  /** 必须使用tenant范围条件；专用库物理释放另需独立、可验证的CREATED_BY_JOB所有权适配器。 */
  readonly moduleHooks: TenantPurgeEffectProvider;
  readonly dataCleanup: TenantPurgeDataCleanupProvider;
  readonly secretCleanup: TenantPurgeSecretCleanupProvider;
  readonly dataProviderId: string;
  readonly secretProviderId: string;
}

export interface TenantPurgeWorker {
  runOneStep(actor: TenantContext, lease: TenantPurgeLease): Promise<'STEP_COMPLETED' | 'UNKNOWN' | 'FAILED' | 'COMPLETE'>;
}

export interface TenantArchiveRetentionPolicy {
  /** 返回租户当前明示的保留毫秒数；没有配置时返回null，不使用隐式默认值。 */
  getRetentionMs(actor: TenantContext, tenantId: string): Promise<number | null>;
}

export interface TenantPurgeStarter {
  /** 使用租户安全意图和排他屏障进入PURGING；PENDING表示等待屏障，可用原工作流重放。 */
  start(actor: TenantContext, workflowId: string, tenantId: string, expectedTenantVersion: number): Promise<'STARTED' | 'PENDING'>;
}

export type { TenantPurgeModuleHook };

export type TenantLifecycleTarget = Pick<Tenant, 'id' | 'localState' | 'provisioningState' | 'version'>;
