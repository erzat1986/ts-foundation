import type { IdentityManagementRepository, ManagementPolicy } from '../model/administration.js';
import type { Tenant, TenantReadView, TenantTreeReadView } from '../model/tenant.js';
import type { TenantMoveImpactData } from '../model/tenant-move-impact.js';
import type { BusinessScope, PermitKind, TenantContext, VerifiedIdentity } from '../model/identity.js';
import type { ConfigValue, JsonValue } from '../model/config.js';
import type { SecurityChangeTarget, SecurityChangeResult } from '../model/security-change.js';
import type { TenantMoveGrantDeltaEntry } from '../model/security-change.js';
import type { AccessGrant, GrantAuthority } from '../model/access-grant.js';
import type { ConfigGroupNode, ConfigNode, ConfigScope, ConfigValueNode } from '../model/config-node.js';
import type { ThirdPartyTenantMapping } from '../model/third-mapping.js';
import type { RegistryCategory, RegistryNode } from '../model/registry.js';
import type { SecretBindingRepository } from './secret-intent.js';
import type { RequestIdempotencyRepository } from './idempotency.js';
import type { AdministratorGrant, Membership } from '../model/administration.js';

export interface Clock { now(): string; }
export type { RequestIdempotencyKey, RequestIdempotencyClaim, RequestIdempotencyRepository } from './idempotency.js';
export interface TenantSubtreeNode { readonly id: string; readonly parentId: string | null; readonly relativeDepth: number; }
export interface IdentityAdapter { verify(credential: unknown): Promise<VerifiedIdentity>; }
export interface TenantRepository {
  get(id: string): Promise<Tenant | null>;
  getReadView(id: string): Promise<TenantReadView | null>;
  /** Bounded page of tenants covered by the subject's active `action` grants. */
  listManaged(subjectId: string, action: string, afterTenantId: string | null, limit: number, filters?: {
    readonly search?: string; readonly localState?: Tenant['localState'];
    readonly provisioningState?: Tenant['provisioningState']; readonly isolationMode?: Tenant['isolationMode'];
  }): Promise<readonly TenantReadView[]>;
  insert(tenant: Tenant): Promise<void>;
  updateVersioned(tenant: Tenant, expectedVersion: number): Promise<void>;
  lockTree(): Promise<void>;
  lockTreeShared(): Promise<void>;
  getTreeVersion(): Promise<number>;
  incrementTreeVersion(): Promise<number>;
  listAncestors(id: string, maxDepth: number): Promise<readonly Tenant[]>;
  /** Returns a bounded keyset page in depth/id order. */
  listTreePage(id: string, relation: 'ancestors' | 'descendants' | 'children', includeSelf: boolean,
    after: TenantTreePagePosition | null, limit: number): Promise<readonly TenantTreeReadView[]>;
  getValidatedSubtree(id: string, maxDepth: number, maxNodes?: number): Promise<readonly TenantSubtreeNode[]>;
  insertClosure(id: string, parentId: string | null, ancestorIds: readonly string[]): Promise<void>;
  rebuildClosure(maxDepth: number): Promise<number>;
  moveSubtree(sourceId: string, expectedParentId: string, newParentId: string, expectedTenantVersion: number,
    expectedTargetVersion: number, expectedTreeVersion: number, expectedMovedTenantIds: readonly string[],
    expectedGrantVersions: readonly { readonly id: string; readonly version: number }[], evaluatedAt: string,
    closureDelta: TenantClosureDelta): Promise<number>;
}
/** Depth is part of a tree-page position so a moved node cannot silently shift the continuation point. */
export interface TenantTreePagePosition { readonly id: string; readonly depth: number; }
/** Data needed to calculate the before/after tenant-move configuration and administrator scope impact. */
export interface TenantMoveImpactRepository {
  load(input: { readonly sourceId: string; readonly targetParentId: string; readonly movedTenantIds: readonly string[] }): Promise<TenantMoveImpactData>;
}
export interface TenantClosureEdge { readonly ancestorId: string; readonly descendantId: string; readonly depth: number; }
export interface TenantClosureDelta { readonly remove: readonly TenantClosureEdge[]; readonly add: readonly TenantClosureEdge[]; }
export interface AuditEntry {
  readonly eventId: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly actorId: string;
  readonly action: string;
  readonly requestId: string;
  readonly occurredAt: string;
}
export interface BusinessGrantRepository {
  /**
   * Returns active descendant-scoped grants whose targetTenantId exactly matches one of the supplied IDs.
   * This method does not expand tenant_closure; callers must provide the complete exact target set for their comparison.
   */
  listActiveDescendantGrants(targetTenantIds: readonly string[], evaluatedAt: string): Promise<readonly AccessGrant[]>;
  getAccessGrant(id: string): Promise<AccessGrant | null>;
  revokeAccessGrant(id: string, expectedVersion: number): Promise<AccessGrant>;
  updateAccessGrant(grant: AccessGrant, expectedVersion: number): Promise<AccessGrant>;
  insertAccessGrant(grant: AccessGrant, issuerId: string): Promise<void>;
  listByTenantPage?(tenantId: string, limit: number, afterGrantId?: string): Promise<readonly AccessGrant[]>;
}
export interface GrantAuthorityRequest {
  readonly targetTenantId: string;
  readonly resource: string;
  readonly actions: readonly string[];
}
export interface GrantAuthorityPolicy {
  grantAuthority(actor: TenantContext, request: GrantAuthorityRequest): Promise<GrantAuthority>;
}
export interface OutboxEntry {
  readonly eventId: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly type: string;
  readonly payload: JsonValue;
  readonly occurredAt: string;
}
export interface TransactionScope {
  readonly identities: IdentityManagementRepository;
  readonly membershipQueries?: MembershipQueryRepository;
  readonly administratorQueries?: AdministratorQueryRepository;
  readonly businessGrants: BusinessGrantRepository;
  readonly management: ManagementPolicy;
  readonly tenants: TenantRepository;
  readonly tenantMoveImpacts: TenantMoveImpactRepository;
  /**
   * Optional extension for direct Core mutations. Omitting it does not make a
   * mutation replay-safe; retryable HTTP adapters must require a stable key and
   * fail closed when their transaction adapter lacks this capability.
   */
  readonly idempotency?: RequestIdempotencyRepository;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}
/** Tenant-scoped read port kept separate from identity administration writes. */
export interface MembershipQueryRepository {
  listByTenantPage(tenantId: string, limit: number, afterSubjectId?: string): Promise<readonly Membership[]>;
}
/** Administrator reads are isolated from identity writes and queried with a bounded tenant keyset. */
export interface AdministratorQueryRepository {
  listAdministratorsByTenantPage(tenantId: string, limit: number, afterId?: string): Promise<readonly AdministratorGrant[]>;
}
export interface UnitOfWork {
  transaction<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T>;
}
/** 配置节点通过独立事务端口写入，避免把配置树约束混入身份管理写路径。 */
export interface ConfigNodeRepository {
  lockScope(scope: ConfigScope): Promise<void>;
  getScopeVersion(scope: ConfigScope): Promise<number>;
  list(scope: ConfigScope): Promise<readonly ConfigNode[]>;
  /** 返回根节点祖先链和请求子树；子树和祖先链分别限额，超限抛TREE_LIMIT_EXCEEDED。 */
  listSubtree(scope: ConfigScope, groupId: string, maxNodes: number): Promise<readonly ConfigNode[]>;
  insert(node: ConfigNode, expectedScopeVersion: number): Promise<number>;
  updateValue(scope: ConfigScope, id: string, setting: ConfigValue | null, expectedNodeVersion: number, expectedScopeVersion: number): Promise<{ readonly node: ConfigValueNode | null; readonly scopeVersion: number }>;
  updateNode(scope: ConfigScope, id: string, change: { readonly parentId?: string | null; readonly name?: string; readonly orderKey?: string; readonly namespace?: string; readonly key?: string; readonly setting?: ConfigValue }, expectedNodeVersion: number, expectedScopeVersion: number): Promise<{ readonly node: ConfigNode; readonly scopeVersion: number }>;
  updateGroup(scope: ConfigScope, id: string, change: { readonly name?: string; readonly orderKey?: string; readonly state?: 'ACTIVE' | 'INACTIVE' | 'DELETED' }, expectedNodeVersion: number, expectedScopeVersion: number): Promise<{ readonly node: ConfigGroupNode; readonly scopeVersion: number }>;
}
/** 独立只读端口为tenant config API提供数据库端有界keyset分页。 */
export interface ConfigNodeQueryRepository {
  listPage(scope: ConfigScope, limit: number, afterId: string | null): Promise<readonly ConfigNode[]>;
}
export interface ConfigNodeTransactionScope {
  readonly configNodes: ConfigNodeRepository;
  readonly configNodeQueries?: ConfigNodeQueryRepository;
  readonly secretBindings?: Pick<SecretBindingRepository, 'getOwnerVersion' | 'set' | 'delete'>;
  readonly idempotency?: RequestIdempotencyRepository;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}
export interface ConfigNodeUnitOfWork {
  transaction<T>(work: (scope: ConfigNodeTransactionScope) => Promise<T>): Promise<T>;
}
/** 第三方映射管理专用事务端口；不含秘密字段或秘密存储能力。 */
export interface ThirdMappingRepository {
  /** 可选能力，供按记录ID访问的管理API使用并兼容历史仓储实现。 */
  getById?(id: string): Promise<ThirdPartyTenantMapping | null>;
  getByTenantAndSystemCode(tenantId: string, systemCode: string): Promise<ThirdPartyTenantMapping | null>;
  listByTenant(tenantId: string): Promise<readonly ThirdPartyTenantMapping[]>;
  listByTenantPage(tenantId: string, limit: number, afterSystemCode?: string): Promise<readonly ThirdPartyTenantMapping[]>;
  listByTenantIds(tenantIds: readonly string[], systemCode: string): Promise<readonly ThirdPartyTenantMapping[]>;
  listEffectivePageCandidates?(tenantIds: readonly string[], limit: number, afterSystemCode?: string): Promise<{
    readonly systemCodes: readonly string[];
    readonly candidates: readonly ThirdPartyTenantMapping[];
  }>;
  insert(mapping: ThirdPartyTenantMapping): Promise<void>;
  updateVersioned(mapping: ThirdPartyTenantMapping, expectedVersion: number, expectedSystemCode?: string): Promise<void>;
  /** Writes metadata after secret_binding already advanced the owner version in this same transaction. */
  updateVersionedAfterSecretBinding?(mapping: ThirdPartyTenantMapping, expectedVersion: number, expectedSystemCode: string): Promise<void>;
  disableVersioned(tenantId: string, systemCode: string, expectedVersion: number): Promise<ThirdPartyTenantMapping>;
}
export interface ThirdMappingTransactionScope {
  readonly thirdMappings: ThirdMappingRepository;
  readonly tenants: Pick<TenantRepository, 'get' | 'listAncestors'>;
  readonly management: Pick<ManagementPolicy, 'checkManagement'>;
  readonly secretBindings?: Pick<SecretBindingRepository, 'getOwnerVersion' | 'set'>;
  readonly idempotency?: RequestIdempotencyRepository;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}
export interface ThirdMappingUnitOfWork {
  transaction<T>(work: (scope: ThirdMappingTransactionScope) => Promise<T>): Promise<T>;
}
export interface RegistryRepository {
  lock(category: RegistryCategory): Promise<void>;
  getTreeVersion(category: RegistryCategory): Promise<number>;
  list(category: RegistryCategory): Promise<readonly RegistryNode[]>;
  /**
   * Optional bounded-read extension for platform catalog APIs. Existing adapters can omit it
   * for non-page operations; page callers must fail closed and must not fall back to list().
   */
  listPage?(category: RegistryCategory, limit: number, afterId: string | null): Promise<readonly RegistryNode[]>;
  /** Optional bounded-read extension containing only physical datasource sources, never groups. */
  listDatasourceSourcePage?(limit: number, afterId: string | null): Promise<readonly RegistryNode[]>;
  getReferenceCount(category: RegistryCategory, id: string): Promise<number>;
  insert(node: RegistryNode, expectedTreeVersion: number): Promise<number>;
  updateVersioned(node: RegistryNode, expectedNodeVersion: number, expectedTreeVersion: number): Promise<number>;
}
export interface RegistryTransactionScope {
  readonly registry: RegistryRepository;
  readonly management: Pick<ManagementPolicy, 'checkPlatform'>;
  readonly secretBindings?: Pick<SecretBindingRepository, 'getOwnerVersion' | 'set'>;
  readonly idempotency?: RequestIdempotencyRepository;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}
export interface RegistryUnitOfWork {
  transaction<T>(work: (scope: RegistryTransactionScope) => Promise<T>): Promise<T>;
}
export interface ConfigNodeAuthorization {
  checkManagement(actor: TenantContext, targetTenantId: string, action: string): Promise<void>;
  checkPlatform(actor: TenantContext, action: string): Promise<void>;
}
export interface SecurityChangeCoordinator {
  run<Target extends SecurityChangeTarget, T>(actor: TenantContext, target: Target,
    authorize: (tx: TransactionScope, target: Target) => Promise<void>,
    mutate: (tx: TransactionScope, target: Target) => Promise<T>): Promise<SecurityChangeResult<T>>;
  resume<Target extends SecurityChangeTarget, T>(actor: TenantContext, intentId: string, kind: Target['kind'],
    authorize: (tx: TransactionScope, target: Target) => Promise<void>,
    mutate: (tx: TransactionScope, target: Target) => Promise<T>): Promise<SecurityChangeResult<T>>;
}
export interface GrantExpansionApprovalPolicy {
  /** 只读取并验证planHash对应的既有审批；必须幂等、只读。人工审批须在调用execute前完成。 */
  assertGrantExpansionPreapproved(actor: TenantContext, request: { readonly planHash: string; readonly added: readonly TenantMoveGrantDeltaEntry[] }): Promise<void>;
}
export interface AuthorizationPort {
  checkManagement(actor: TenantContext, targetTenantId: string, action: string): Promise<void>;
  checkBusiness(actor: TenantContext, scope: BusinessScope): Promise<void>;
  runAuthorizedEffect<T>(actor: TenantContext, scope: BusinessScope, kind: PermitKind, effect: () => Promise<T>): Promise<T>;
}
export type { SecretBindingRepository, SecretIntentRepository, SecretIntentTransactionScope, SecretIntentUnitOfWork, SecretStore, SecretStoreResolver,
  SecretWriteReceipt, SecretDeleteReceipt, SecretReceiptLookup, SecretIntentAuthorization } from './secret-intent.js';
export type { DatasourceBindingRepository, DatasourceBindingTransactionScope, DatasourceBindingUnitOfWork,
  DatasourceBindingClock, DatasourceBindingAuthorizationActor, DatasourceBindingPagePosition } from './datasource-binding.js';
export type { CreateOrReplayProvisioningRequest, ProvisioningRequestHasher, ProvisioningRequestIdempotencyKey,
  ProvisioningRequestOutcome, ProvisioningRequestTransactionScope, ProvisioningRequestUnitOfWork,
  ProvisioningWorkflowRequest } from './provisioning-request.js';
export type { ProvisioningPlanRepository, ProvisioningPlanTransactionScope, ProvisioningPlanUnitOfWork } from './provisioning-plan.js';
export type { ProvisioningResourceProvider, ProvisioningProviderInput, ProvisioningProviderOutcome, ProvisioningEvidenceOutcome, ProvisioningResourceRepository, ProvisioningResourceTransactionScope, ProvisioningResourceUnitOfWork, ProvisioningWorkflowContext } from './provisioning-resource.js';
export type { ProvisioningWorkflowRepository, ProvisioningWorkflowStepExecutor, ProvisioningWorkflowCompletion } from './provisioning-workflow.js';
export type { IsolationMigrationLease, IsolationMigrationRepository, IsolationMigrationProvider,
  IsolationMigrationCopyResult, IsolationMigrationCopyLookup, IsolationMigrationVerifyResult,
  IsolationMigrationDatasetProof } from './isolation-migration.js';
export type { TenantLifecycleRepository, TenantLifecycleTransactionScope, TenantLifecycleUnitOfWork,
  TenantArchiveRetentionPolicy, TenantPurgeStarter, TenantLifecycleTarget, TenantPurgeExecutionRepository,
  TenantPurgeEffectProvider, TenantPurgeDataCleanupProvider, TenantPurgeProviders, TenantPurgeWorker, TenantPurgeModuleHook } from './tenant-lifecycle.js';
