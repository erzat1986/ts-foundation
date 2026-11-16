import type { IdentityManagementRepository, ManagementPolicy } from '../model/administration.js';
import type { Tenant } from '../model/tenant.js';
import type { BusinessScope, PermitKind, TenantContext, VerifiedIdentity } from '../model/identity.js';
import type { JsonValue } from '../model/config.js';
import type { SecurityChangeTarget, SecurityChangeResult } from '../model/security-change.js';
import type { AccessGrant, GrantAuthority } from '../model/access-grant.js';

export interface Clock { now(): string; }
export interface IdentityAdapter { verify(credential: unknown): Promise<VerifiedIdentity>; }
export interface TenantRepository {
  get(id: string): Promise<Tenant | null>;
  insert(tenant: Tenant): Promise<void>;
  updateVersioned(tenant: Tenant, expectedVersion: number): Promise<void>;
  lockTree(): Promise<void>;
  listAncestors(id: string): Promise<readonly Tenant[]>;
  listTree(id: string, relation: 'ancestors' | 'descendants' | 'children', includeSelf: boolean): Promise<readonly Tenant[]>;
  insertClosure(id: string, parentId: string | null, ancestorIds: readonly string[]): Promise<void>;
  rebuildClosure(maxDepth: number): Promise<number>;
}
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
  getAccessGrant(id: string): Promise<AccessGrant | null>;
  revokeAccessGrant(id: string, expectedVersion: number): Promise<AccessGrant>;
  insertAccessGrant(grant: AccessGrant, issuerId: string): Promise<void>;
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
  readonly businessGrants: BusinessGrantRepository;
  readonly management: ManagementPolicy;
  readonly tenants: TenantRepository;
  appendAudit(entry: AuditEntry): Promise<void>;
  appendOutbox(entry: OutboxEntry): Promise<void>;
}
export interface UnitOfWork {
  transaction<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T>;
}
export interface SecurityChangeCoordinator {
  run<Target extends SecurityChangeTarget, T>(actor: TenantContext, target: Target,
    authorize: (tx: TransactionScope, target: Target) => Promise<void>,
    mutate: (tx: TransactionScope, target: Target) => Promise<T>): Promise<SecurityChangeResult<T>>;
  resume<Target extends SecurityChangeTarget, T>(actor: TenantContext, intentId: string, kind: Target['kind'],
    authorize: (tx: TransactionScope, target: Target) => Promise<void>,
    mutate: (tx: TransactionScope, target: Target) => Promise<T>): Promise<SecurityChangeResult<T>>;
}
export interface AuthorizationPort {
  checkManagement(actor: TenantContext, targetTenantId: string, action: string): Promise<void>;
  checkBusiness(actor: TenantContext, scope: BusinessScope): Promise<void>;
  runAuthorizedEffect<T>(actor: TenantContext, scope: BusinessScope, kind: PermitKind, effect: () => Promise<T>): Promise<T>;
}
