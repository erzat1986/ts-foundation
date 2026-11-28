import type { TenantContext } from '../model/identity.js';
import type { IsolationMigration } from '../model/isolation-migration.js';

/** 每次运行都需由持久仓储验证owner、attempt和数据库lease deadline。 */
export interface IsolationMigrationLease {
  readonly id: string;
  readonly owner: string;
  readonly attempt: number;
}

export type IsolationMigrationCopyResult =
  | { readonly status: 'CONFIRMED'; readonly receiptReference: string }
  | { readonly status: 'UNKNOWN' }
  | { readonly status: 'FAILED_NO_EFFECT' };
export type IsolationMigrationCopyLookup =
  | { readonly status: 'NOT_FOUND' }
  | { readonly status: 'UNKNOWN' }
  | { readonly status: 'FAILED_NO_EFFECT' }
  | { readonly status: 'CONFIRMED'; readonly receiptReference: string };
export type IsolationMigrationDatasetProof = {
  readonly sourceCount: number;
  readonly targetCount: number;
  readonly sourceChecksum: string;
  readonly targetChecksum: string;
};
export type IsolationMigrationVerifyResult =
  | ({ readonly status: 'VERIFIED' } & IsolationMigrationDatasetProof)
  | { readonly status: 'UNKNOWN' }
  | { readonly status: 'MISMATCH' };

/**
 * 固定迁移操作。PG实现必须每次校验actor与lease，并将checkpoint与freeze/route写入原子持久化。
 */
export interface IsolationMigrationRepository {
  loadForExecution(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<IsolationMigration>;
  /** Persist authorization loss for the same fenced attempt even after its deadline, without touching a successor lease. */
  recordAuthorizationLoss(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<boolean>;
  checkpoint(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void>;
  /** Copy receipt and migration cursor must commit atomically. */
  checkpointCopy(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration,
    datasetId: string, operationKey: string, receiptReference: string): Promise<void>;
  getCopyReceipt(actor: TenantContext, migrationId: string, datasetId: string, lease: IsolationMigrationLease): Promise<string | null>;
  switchRoutes(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void>;
  unfreeze(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void>;
  beginRollback(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void>;
  checkpointRollbackCopy(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration,
    datasetId: string, operationKey: string, receiptReference: string): Promise<void>;
  getRollbackCopyReceipt(actor: TenantContext, migrationId: string, datasetId: string, lease: IsolationMigrationLease): Promise<string | null>;
  restoreRoutes(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void>;
  restoreAuthorization(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void>;
}

/**
 * Host provider fencing contract:
 * - validate the current lease attempt before accepting work and fence stale attempts at the effect sink;
 * - use operationKey as a durable idempotency key across process retries;
 * - lookup NOT_FOUND is authoritative only when no accepted/in-flight effect for that key can later commit;
 * - otherwise report UNKNOWN and let the migration remain frozen for reconciliation.
 * Lease expiry cannot cancel an already accepted remote operation; adapters must enforce this contract.
 */
export interface IsolationMigrationProvider {
  /** 查询固定operationKey的持久化结果；不得把仍可能完成的请求报告为NOT_FOUND。 */
  lookupCopy(actor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string,
    lease: IsolationMigrationLease): Promise<IsolationMigrationCopyLookup>;
  copyDataset(actor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string,
    lease: IsolationMigrationLease): Promise<IsolationMigrationCopyResult>;
  lookupRollbackCopy(actor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string,
    lease: IsolationMigrationLease): Promise<IsolationMigrationCopyLookup>;
  copyDatasetBack(actor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string,
    lease: IsolationMigrationLease): Promise<IsolationMigrationCopyResult>;
  verifyDataset(actor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string,
    lease: IsolationMigrationLease): Promise<IsolationMigrationVerifyResult>;
  verifyDatasetBack(actor: TenantContext, migration: IsolationMigration, datasetId: string, operationKey: string,
    lease: IsolationMigrationLease): Promise<IsolationMigrationVerifyResult>;
  /**
   * Read-only snapshot verification of the fully migrated target. Must not create remote jobs or mutate target state,
   * and must be safe to repeat after a timeout because the result is checkpointed locally after this call.
   */
  verifyTarget(actor: TenantContext, migration: IsolationMigration, lease: IsolationMigrationLease): Promise<IsolationMigrationVerifyResult>;
}
