import type { IdentityManagementRepository, ManagementPolicy } from '../model/administration.js';
import type { TenantContext, VerifiedIdentity } from '../model/identity.js';
import type { AuditEntry, OutboxEntry } from './index.js';
import type { OpaqueReceiptRef, OpaqueSecretRef, SecretBindingOwner, SecretIntent, SecretOwner } from '../model/secret-intent.js';

export interface SecretWriteReceipt {
  readonly secretRef: OpaqueSecretRef;
  readonly receiptRef: OpaqueReceiptRef | null;
}
export interface SecretDeleteReceipt {
  readonly receiptRef: OpaqueReceiptRef | null;
}
export type SecretReceiptLookup =
  | { readonly status: 'CONFIRMED'; readonly operation: 'WRITE'; readonly secretRef: OpaqueSecretRef; readonly receiptRef: OpaqueReceiptRef | null }
  | { readonly status: 'CONFIRMED'; readonly operation: 'DELETE'; readonly receiptRef: OpaqueReceiptRef | null }
  | { readonly status: 'FAILED_NO_EFFECT'; readonly operation: 'WRITE' | 'DELETE'; readonly receiptRef: OpaqueReceiptRef | null }
  | { readonly status: 'UNKNOWN' | 'NOT_FOUND'; readonly operation: 'WRITE' | 'DELETE' };

/** 不提供read/get/list秘密值接口；未知结果只能按operation key查询回执。 */
export interface SecretStore {
  /** Adapter必须按operationKey保证幂等；网络结果未知时调用者不得盲目重放。 */
  put(request: { readonly operationKey: string; readonly owner: SecretOwner; readonly value: string }): Promise<SecretWriteReceipt>;
  /**
   * Adapter必须按operationKey保证幂等；若secretRef已被权威确认不存在，
   * 应把删除归一化为成功回执。成功响应只返回opaque receipt。
   */
  delete(request: { readonly operationKey: string; readonly secretRef: OpaqueSecretRef }): Promise<SecretDeleteReceipt>;
  /**
   * 只查询外部操作回执；NOT_FOUND代表没有查到该operationKey的回执，
   * 不代表secretRef不存在，也不代表原操作未执行；未知时不得清除本地引用或重放。
   */
  lookup(request: { readonly operationKey: string; readonly operation: 'WRITE' | 'DELETE' }): Promise<SecretReceiptLookup>;
}
export interface SecretStoreResolver { get(providerId: string): SecretStore | null; }
export interface SecretIntentAuthorization {
  revalidate(actor: VerifiedIdentity): Promise<void>;
  checkPlatform(actor: TenantContext, action: string): Promise<void>;
}
export interface SecretIntentRepository {
  get(id: string): Promise<SecretIntent | null>;
  findPending(owner: SecretOwner): Promise<SecretIntent | null>;
  create(intent: SecretIntent): Promise<void>;
  compareAndSet(intent: SecretIntent, expectedVersion: number): Promise<void>;
}
export interface SecretBindingRepository {
  getOwnerVersion(owner: SecretBindingOwner): Promise<number>;
  /** Cleanup may remove a confirmed old reference after the owner becomes inactive. */
  getOwnerVersionForCleanup(owner: SecretBindingOwner): Promise<number>;
  get(owner: SecretBindingOwner): Promise<{ readonly secretRef: OpaqueSecretRef; readonly ownerVersion: number } | null>;
  set(owner: SecretBindingOwner, secretRef: OpaqueSecretRef, expectedOwnerVersion: number): Promise<number>;
  delete(owner: SecretBindingOwner, expectedOwnerVersion: number): Promise<number>;
}
export interface SecretIntentTransactionScope {
  readonly intents: SecretIntentRepository;
  readonly bindings: SecretBindingRepository;
  readonly identities: Pick<IdentityManagementRepository, 'verifyIdentity'>;
  readonly management: Pick<ManagementPolicy, 'checkPlatform'>;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}
export interface SecretIntentUnitOfWork {
  transaction<T>(work: (scope: SecretIntentTransactionScope) => Promise<T>): Promise<T>;
}
