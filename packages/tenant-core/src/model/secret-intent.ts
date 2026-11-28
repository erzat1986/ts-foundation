export type SecretOperation = 'PUT' | 'ROTATE' | 'DELETE';
export type SecretIntentState =
  | 'PREPARED' | 'WRITE_UNKNOWN' | 'STORED' | 'DELETE_UNKNOWN' | 'STORE_DELETED'
  | 'DB_COMMITTED' | 'CLEANUP_PENDING' | 'BLOCKED_AUTH' | 'CONFLICT' | 'FAILED' | 'COMPLETE';

export interface SecretOwner {
  readonly kind: 'THIRD_PARTY_MAPPING' | 'DATASOURCE_SOURCE';
  readonly id: string;
  readonly slot: string;
}
/** 配置节点只保存独立SecretRef绑定，不进入SecretStore写入intent流程。 */
export interface ConfigSecretOwner {
  readonly kind: 'CONFIG_NODE';
  readonly id: string;
  readonly slot: 'value';
}
export type SecretBindingOwner = SecretOwner | ConfigSecretOwner;
export interface SecretIntentActor {
  readonly subjectId: string;
  readonly sessionRef: string;
}

declare const secretRefBrand: unique symbol;
declare const receiptRefBrand: unique symbol;
export type OpaqueSecretRef = string & { readonly [secretRefBrand]: true };
export type OpaqueReceiptRef = string & { readonly [receiptRefBrand]: true };

/** 持久模型只携带不透明引用，不包含secret value、密文或摘要。 */
interface SecretIntentBase {
  readonly id: string;
  readonly owner: SecretOwner;
  readonly operation: SecretOperation;
  readonly expectedOwnerVersion: number;
  readonly actor: SecretIntentActor;
  readonly providerId: string;
  readonly writeKey: string;
  readonly deleteKey: string;
  readonly oldSecretRef: OpaqueSecretRef | null;
  readonly newSecretRef: OpaqueSecretRef | null;
  readonly writeReceiptRef: OpaqueReceiptRef | null;
  readonly deleteReceiptRef: OpaqueReceiptRef | null;
  readonly state: SecretIntentState;
  /** BLOCKED_AUTH恢复时只能回到进入阻断前的精确状态。 */
  readonly resumeState: Exclude<SecretIntentState, 'BLOCKED_AUTH' | 'CONFLICT' | 'FAILED' | 'COMPLETE'> | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** cleanupNoEffect必须保留对应的SecretRef；适配器receiptRef按端口合同仍可为空。 */
type SecretCleanupMetadata =
  | { readonly cleanupTarget: null; readonly cleanupNoEffect?: never }
  | { readonly cleanupTarget: 'NEW_REF'; readonly cleanupNoEffect?: never; readonly newSecretRef: OpaqueSecretRef }
  | { readonly cleanupTarget: 'OLD_REF'; readonly cleanupNoEffect?: never; readonly oldSecretRef: OpaqueSecretRef }
  | { readonly cleanupTarget: 'NEW_REF'; readonly cleanupNoEffect: true; readonly newSecretRef: OpaqueSecretRef }
  | { readonly cleanupTarget: 'OLD_REF'; readonly cleanupNoEffect: true; readonly oldSecretRef: OpaqueSecretRef };

/** Receipt-only cleanup targets: an orphaned new ref or the replaced old ref. */
export type SecretIntent = SecretIntentBase & SecretCleanupMetadata;
