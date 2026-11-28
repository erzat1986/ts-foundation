import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type {
  IsolationMigration, IsolationMigrationRunResult, IsolationMigrationStep,
} from '../model/isolation-migration.js';
import { advanceIsolationMigration } from '../policies/isolation-migration.js';
import type { IsolationMigrationLease, IsolationMigrationProvider, IsolationMigrationRepository } from '../ports/isolation-migration.js';

export interface IsolationMigrationRunnerOptions {
  readonly repository: IsolationMigrationRepository;
  readonly provider: IsolationMigrationProvider;
  readonly now: () => string;
  /** 运行时适配器可在快照时保留可信上下文标记。 */
  readonly snapshotActor?: (actor: TenantContext) => TenantContext;
}

/** 单次只运行一个固定步骤；新鲜actor与必需lease由每次调用提供。 */
export class IsolationMigrationRunner {
  constructor(private readonly options: IsolationMigrationRunnerOptions) {}

  async runNext(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<IsolationMigrationRunResult> {
    actor = snapshotActorContext(actor);
    if (!actor || typeof actor !== 'object' || !migrationId || !lease || lease.id !== migrationId
      || !lease.owner || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1) throw new TenantError('INVALID_LEASE');
    const actorSnapshot = this.snapshotActor(actor);
    const migration = await this.options.repository.loadForExecution(actorSnapshot, migrationId, lease);
    if (migration.id !== migrationId) throw new TenantError('CONFLICT');
    try {
    if (migration.state === 'COMPLETE') return { status: 'COMPLETE' };
    if (migration.state === 'UNKNOWN') {
      if (migration.resumeState === 'COPYING') return await this.copyDataset(actorSnapshot, lease, migration, true);
      if (migration.resumeState === 'VERIFYING') return await this.verifyDataset(actorSnapshot, lease, migration, true);
      if (migration.resumeState === 'ROLLBACK_COPYING') return await this.copyRollbackDataset(actorSnapshot, lease, migration, true);
      if (migration.resumeState === 'ROLLBACK_VERIFYING') return await this.verifyRollbackDataset(actorSnapshot, lease, migration, true);
      if (migration.resumeState === 'VERIFYING_TARGET') return await this.verifyTarget(actorSnapshot,lease,
        Object.freeze({ ...migration, state: 'VERIFYING_TARGET' as const, resumeState: null }));
      return { status: 'UNKNOWN', step: stepForResume(migration.resumeState) };
    }
    if (migration.state === 'BLOCKED_AUTH') return { status: 'BLOCKED_AUTH' };
    if (migration.state === 'FAILED' || migration.state === 'ROLLED_BACK') {
      throw new TenantError('CONFLICT');
    }

    switch (migration.state) {
      case 'REQUESTED':
        return await this.checkpoint(actorSnapshot, lease, migration, 'WRITE_FROZEN', 'FREEZE_WRITES');
      case 'WRITE_FROZEN':
        return await this.checkpoint(actorSnapshot, lease, migration, 'COPY_STARTED', 'START_COPY');
      case 'COPYING':
        return await this.copyDataset(actorSnapshot, lease, migration);
      case 'VERIFYING':
        return await this.verifyDataset(actorSnapshot, lease, migration);
      case 'ALL_FROZEN': {
        const next = advanceIsolationMigration(migration, 'ROUTES_SWITCHED', this.options.now());
        await this.options.repository.switchRoutes(actorSnapshot, lease, migration.version, next);
        return { status: 'STEP_COMPLETED', step: 'SWITCH_ROUTES' };
      }
      case 'SWITCHED':
        return await this.checkpoint(actorSnapshot, lease, migration, 'TARGET_VERIFY_STARTED', 'START_TARGET_VERIFY');
      case 'VERIFYING_TARGET':
        return await this.verifyTarget(actorSnapshot, lease, migration);
      case 'UNFREEZING': {
        const next = advanceIsolationMigration(migration, 'UNFROZEN', this.options.now());
        await this.options.repository.unfreeze(actorSnapshot, lease, migration.version, next);
        return { status: 'STEP_COMPLETED', step: 'UNFREEZE' };
      }
      case 'ROLLBACK_COPYING':
        return await this.copyRollbackDataset(actorSnapshot, lease, migration);
      case 'ROLLBACK_VERIFYING':
        return await this.verifyRollbackDataset(actorSnapshot, lease, migration);
      case 'ROLLBACK_RESTORING': {
        const next = advanceIsolationMigration(migration, 'ROLLBACK_ROUTES_RESTORED', this.options.now());
        await this.options.repository.restoreRoutes(actorSnapshot, lease, migration.version, next);
        return { status: 'STEP_COMPLETED', step: 'RESTORE_ROUTES' };
      }
      default:
        throw new TenantError('CONFLICT');
    }
    } catch (error) {
      // Provider effects can finish just before authorization is revoked. Re-read through
      // the durable repository so it records BLOCKED_AUTH at the exact persisted phase.
      if (!isAuthorizationFailure(error)) throw error;
      if (await this.options.repository.recordAuthorizationLoss(actorSnapshot, migrationId, lease)) return { status: 'BLOCKED_AUTH' };
      throw error;
    }
  }

  /** 回滚是显式管理动作；启动时在持久冻结屏障内排空当前目标路由的许可。 */
  async requestRollback(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<void> {
    actor = snapshotActorContext(actor);
    if (!actor || typeof actor !== 'object' || !migrationId || !lease || lease.id !== migrationId
      || !lease.owner || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1) throw new TenantError('INVALID_LEASE');
    const actorSnapshot = this.snapshotActor(actor);
    const migration = await this.options.repository.loadForExecution(actorSnapshot, migrationId, lease);
    if (migration.state !== 'COMPLETE') throw new TenantError('CONFLICT');
    const next = advanceIsolationMigration(migration, 'ROLLBACK_REQUESTED', this.options.now());
    await this.options.repository.beginRollback(actorSnapshot, lease, migration.version, next);
  }

  /** 由当前仍有权限的接手人确认恢复精确的持久步骤。 */
  async restoreAuthorization(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<void> {
    actor = snapshotActorContext(actor);
    if (!actor || typeof actor !== 'object' || !migrationId || !lease || lease.id !== migrationId
      || !lease.owner || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1) throw new TenantError('INVALID_LEASE');
    const actorSnapshot = this.snapshotActor(actor);
    const migration = await this.options.repository.loadForExecution(actorSnapshot,migrationId,lease);
    if (migration.state !== 'BLOCKED_AUTH') throw new TenantError('CONFLICT');
    const next = advanceIsolationMigration(migration,'AUTHORIZATION_RESTORED',this.options.now());
    await this.options.repository.restoreAuthorization(actorSnapshot,lease,migration.version,next);
  }

  /** 失败只保留原步骤；重试必须由当前重新授权的操作者显式确认。 */
  async retryFailed(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<void> {
    actor = snapshotActorContext(actor);
    if (!actor || typeof actor !== 'object' || !migrationId || !lease || lease.id !== migrationId
      || !lease.owner || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1) throw new TenantError('INVALID_LEASE');
    const actorSnapshot = this.snapshotActor(actor);
    const migration = await this.options.repository.loadForExecution(actorSnapshot,migrationId,lease);
    if (migration.state !== 'FAILED') throw new TenantError('CONFLICT');
    const next = advanceIsolationMigration(migration,'FAILURE_RETRY_REQUESTED',this.options.now());
    await this.options.repository.checkpoint(actorSnapshot,lease,migration.version,next);
  }

  private async copyDataset(actor: TenantContext, lease: IsolationMigrationLease, migration: IsolationMigration, reconciling = false): Promise<IsolationMigrationRunResult> {
    const datasetId = migration.datasetIds[migration.cursor];
    if (!datasetId) throw new TenantError('CONFLICT');
    const operationKey = stableOperationKey(migration.id, 'copy', datasetId);
    const durableReceipt = await this.options.repository.getCopyReceipt(actor, migration.id, datasetId, lease);
    if (durableReceipt) return this.completeCopy(actor, lease, migration, datasetId, operationKey, durableReceipt, reconciling);
    const lookup = await this.options.provider.lookupCopy(actor, migration, datasetId, operationKey, lease);
    if (lookup.status === 'CONFIRMED') return this.completeCopy(actor, lease, migration, datasetId, operationKey, lookup.receiptReference, reconciling);
    if (lookup.status === 'FAILED_NO_EFFECT') {
      if (!reconciling) return this.checkpoint(actor, lease, migration, 'OPERATION_FAILED', 'COPY_DATASET');
      const resumed = Object.freeze({ ...migration, state: 'COPYING' as const, resumeState: null });
      const failed = advanceIsolationMigration(resumed, 'OPERATION_FAILED', this.options.now());
      await this.options.repository.checkpoint(actor, lease, migration.version, failed);
      return { status: 'FAILED', step: 'COPY_DATASET' };
    }
    if (lookup.status === 'UNKNOWN' || reconciling) {
      return reconciling ? { status: 'UNKNOWN', step: 'COPY_DATASET' }
        : this.checkpoint(actor, lease, migration, 'OUTCOME_UNKNOWN', 'COPY_DATASET', true);
    }
    const result = await this.options.provider.copyDataset(actor, migration, datasetId, operationKey, lease);
    if (result.status === 'UNKNOWN') return this.checkpoint(actor, lease, migration, 'OUTCOME_UNKNOWN', 'COPY_DATASET', true);
    if (result.status === 'FAILED_NO_EFFECT') return this.checkpoint(actor, lease, migration, 'OPERATION_FAILED', 'COPY_DATASET');
    return this.completeCopy(actor, lease, migration, datasetId, operationKey, result.receiptReference, false);
  }

  private async completeCopy(actor: TenantContext, lease: IsolationMigrationLease, migration: IsolationMigration,
    datasetId: string, operationKey: string, receiptReference: string, reconciling: boolean): Promise<IsolationMigrationRunResult> {
    if (typeof receiptReference !== 'string' || receiptReference.length < 1 || receiptReference.length > 512 || receiptReference.trim() !== receiptReference) {
      throw new TenantError('INVALID_INPUT');
    }
    const resumable = reconciling
      ? Object.freeze({ ...migration, state: 'COPYING' as const, resumeState: null })
      : migration;
    const next = advanceIsolationMigration(resumable, 'DATASET_COPIED', this.options.now());
    await this.options.repository.checkpointCopy(actor, lease, migration.version, next, datasetId, operationKey, receiptReference);
    return { status: 'STEP_COMPLETED', step: 'COPY_DATASET' };
  }

  private async verifyDataset(actor: TenantContext, lease: IsolationMigrationLease, migration: IsolationMigration,
    reconciling = false): Promise<IsolationMigrationRunResult> {
    const datasetId = migration.datasetIds[migration.cursor];
    if (!datasetId) throw new TenantError('CONFLICT');
    const result = await this.options.provider.verifyDataset(actor, migration, datasetId,
      stableOperationKey(migration.id, 'verify', datasetId), lease);
    if (result.status === 'UNKNOWN') return reconciling
      ? { status: 'UNKNOWN', step: 'VERIFY_DATASET' }
      : this.checkpoint(actor, lease, migration, 'OUTCOME_UNKNOWN', 'VERIFY_DATASET', true);
    const resumable = reconciling
      ? Object.freeze({ ...migration, state: 'VERIFYING' as const, resumeState: null })
      : migration;
    if (result.status === 'MISMATCH' || !isMatchingProof(result)) {
      const failed = advanceIsolationMigration(resumable, 'VERIFICATION_FAILED', this.options.now());
      await this.options.repository.checkpoint(actor, lease, migration.version, failed);
      return { status: 'FAILED', step: 'VERIFY_DATASET' };
    }
    const verified = advanceIsolationMigration(resumable, 'DATASET_VERIFIED', this.options.now());
    await this.options.repository.checkpoint(actor, lease, migration.version, verified);
    return { status: 'STEP_COMPLETED', step: 'VERIFY_DATASET' };
  }

  private async verifyTarget(actor: TenantContext, lease: IsolationMigrationLease, migration: IsolationMigration): Promise<IsolationMigrationRunResult> {
    const result = await this.options.provider.verifyTarget(actor, migration, lease);
    if (result.status === 'UNKNOWN') return this.checkpoint(actor, lease, migration, 'OUTCOME_UNKNOWN', 'VERIFY_TARGET', true);
    if (result.status === 'MISMATCH' || !isMatchingProof(result)) {
      return this.checkpoint(actor, lease, migration, 'VERIFICATION_FAILED', 'VERIFY_TARGET');
    }
    return this.checkpoint(actor, lease, migration, 'TARGET_VERIFIED', 'VERIFY_TARGET');
  }

  private async copyRollbackDataset(actor: TenantContext, lease: IsolationMigrationLease, migration: IsolationMigration,
    reconciling = false): Promise<IsolationMigrationRunResult> {
    const datasetId = migration.datasetIds[migration.cursor];
    if (!datasetId) throw new TenantError('CONFLICT');
    const operationKey = stableOperationKey(migration.id, 'rollback-copy', datasetId);
    const receipt = await this.options.repository.getRollbackCopyReceipt(actor,migration.id,datasetId,lease);
    if (receipt) return this.completeRollbackCopy(actor,lease,migration,datasetId,operationKey,receipt,reconciling);
    const lookup = await this.options.provider.lookupRollbackCopy(actor,migration,datasetId,operationKey,lease);
    if (lookup.status === 'CONFIRMED') return this.completeRollbackCopy(actor,lease,migration,datasetId,operationKey,lookup.receiptReference,reconciling);
    if (lookup.status === 'FAILED_NO_EFFECT') {
      if (!reconciling) return this.checkpoint(actor,lease,migration,'OPERATION_FAILED','ROLLBACK_COPY_DATASET');
      const resumed = Object.freeze({ ...migration, state: 'ROLLBACK_COPYING' as const, resumeState: null });
      const failed = advanceIsolationMigration(resumed,'OPERATION_FAILED',this.options.now());
      await this.options.repository.checkpoint(actor,lease,migration.version,failed);
      return { status: 'FAILED', step: 'ROLLBACK_COPY_DATASET' };
    }
    if (lookup.status === 'UNKNOWN' || reconciling) return reconciling
      ? { status: 'UNKNOWN', step: 'ROLLBACK_COPY_DATASET' }
      : this.checkpoint(actor,lease,migration,'OUTCOME_UNKNOWN','ROLLBACK_COPY_DATASET',true);
    const result = await this.options.provider.copyDatasetBack(actor,migration,datasetId,operationKey,lease);
    if (result.status === 'UNKNOWN') return this.checkpoint(actor,lease,migration,'OUTCOME_UNKNOWN','ROLLBACK_COPY_DATASET',true);
    if (result.status === 'FAILED_NO_EFFECT') return this.checkpoint(actor,lease,migration,'OPERATION_FAILED','ROLLBACK_COPY_DATASET');
    return this.completeRollbackCopy(actor,lease,migration,datasetId,operationKey,result.receiptReference,false);
  }

  private async completeRollbackCopy(actor: TenantContext, lease: IsolationMigrationLease, migration: IsolationMigration,
    datasetId: string, operationKey: string, receiptReference: string, reconciling: boolean): Promise<IsolationMigrationRunResult> {
    if (typeof receiptReference !== 'string' || receiptReference.length < 1 || receiptReference.length > 512 || receiptReference.trim() !== receiptReference) {
      throw new TenantError('INVALID_INPUT');
    }
    const resumable = reconciling ? Object.freeze({ ...migration, state: 'ROLLBACK_COPYING' as const, resumeState: null }) : migration;
    const next = advanceIsolationMigration(resumable,'ROLLBACK_DATASET_COPIED',this.options.now());
    await this.options.repository.checkpointRollbackCopy(actor,lease,migration.version,next,datasetId,operationKey,receiptReference);
    return { status: 'STEP_COMPLETED', step: 'ROLLBACK_COPY_DATASET' };
  }

  private async verifyRollbackDataset(actor: TenantContext, lease: IsolationMigrationLease, migration: IsolationMigration,
    reconciling = false): Promise<IsolationMigrationRunResult> {
    const datasetId = migration.datasetIds[migration.cursor];
    if (!datasetId) throw new TenantError('CONFLICT');
    const result = await this.options.provider.verifyDatasetBack(actor,migration,datasetId,
      stableOperationKey(migration.id,'rollback-verify',datasetId),lease);
    if (result.status === 'UNKNOWN') return reconciling
      ? { status: 'UNKNOWN', step: 'ROLLBACK_VERIFY_DATASET' }
      : this.checkpoint(actor,lease,migration,'OUTCOME_UNKNOWN','ROLLBACK_VERIFY_DATASET',true);
    const resumable = reconciling ? Object.freeze({ ...migration, state: 'ROLLBACK_VERIFYING' as const, resumeState: null }) : migration;
    if (result.status === 'MISMATCH' || !isMatchingProof(result)) {
      const failed = advanceIsolationMigration(resumable,'VERIFICATION_FAILED',this.options.now());
      await this.options.repository.checkpoint(actor,lease,migration.version,failed);
      return { status: 'FAILED', step: 'ROLLBACK_VERIFY_DATASET' };
    }
    const verified = advanceIsolationMigration(resumable,'ROLLBACK_DATASET_VERIFIED',this.options.now());
    await this.options.repository.checkpoint(actor,lease,migration.version,verified);
    return { status: 'STEP_COMPLETED', step: 'ROLLBACK_VERIFY_DATASET' };
  }

  private async checkpoint(actor: TenantContext, lease: IsolationMigrationLease, migration: IsolationMigration,
    event: Parameters<typeof advanceIsolationMigration>[1], step: IsolationMigrationStep, uncertain?: boolean): Promise<IsolationMigrationRunResult> {
    const next = advanceIsolationMigration(migration, event, this.options.now());
    await this.options.repository.checkpoint(actor, lease, migration.version, next);
    if (event === 'OPERATION_FAILED' || event === 'VERIFICATION_FAILED') return { status: 'FAILED', step };
    if (uncertain) return { status: 'UNKNOWN', step };
    return { status: 'STEP_COMPLETED', step };
  }

  private snapshotActor(actor: TenantContext): TenantContext {
    if (!actor || typeof actor !== 'object' || Array.isArray(actor)) throw new TenantError('INVALID_INPUT');
    return this.options.snapshotActor?.(actor) ?? Object.freeze({ ...actor });
  }
}

function isAuthorizationFailure(error: unknown): boolean {
  return error instanceof TenantError && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED');
}

function stableOperationKey(migrationId: string, phase: 'copy' | 'verify' | 'rollback-copy' | 'rollback-verify', datasetId: string): string {
  return `isolation-migration:${encodeURIComponent(migrationId)}:${phase}:${encodeURIComponent(datasetId)}`;
}

function isMatchingProof(proof: { readonly sourceCount: number; readonly targetCount: number;
  readonly sourceChecksum: string; readonly targetChecksum: string }): boolean {
  return Number.isSafeInteger(proof.sourceCount) && proof.sourceCount >= 0
    && Number.isSafeInteger(proof.targetCount) && proof.targetCount >= 0
    && proof.sourceCount === proof.targetCount
    && /^[a-f0-9]{64}$/.test(proof.sourceChecksum) && /^[a-f0-9]{64}$/.test(proof.targetChecksum)
    && proof.sourceChecksum === proof.targetChecksum;
}

function stepForResume(state: IsolationMigration['resumeState']): IsolationMigrationStep {
  if (state === 'COPYING') return 'COPY_DATASET';
  if (state === 'VERIFYING') return 'VERIFY_DATASET';
  if (state === 'VERIFYING_TARGET') return 'VERIFY_TARGET';
  if (state === 'REQUESTED') return 'FREEZE_WRITES';
  if (state === 'WRITE_FROZEN') return 'START_COPY';
  if (state === 'ALL_FROZEN') return 'SWITCH_ROUTES';
  if (state === 'SWITCHED') return 'START_TARGET_VERIFY';
  if (state === 'UNFREEZING') return 'UNFREEZE';
  if (state === 'ROLLBACK_COPYING') return 'ROLLBACK_COPY_DATASET';
  if (state === 'ROLLBACK_VERIFYING') return 'ROLLBACK_VERIFY_DATASET';
  if (state === 'ROLLBACK_RESTORING') return 'RESTORE_ROUTES';
  throw new TenantError('CONFLICT');
}
