export interface MembershipSecurityTarget {
  readonly kind: 'MEMBERSHIP';
  readonly targetId: string;
  readonly subjectId: string;
  readonly expectedVersion: number;
  readonly requestId?: string;
  readonly intentOperation?: 'MEMBERSHIP_PATCH';
  readonly patch?: MembershipPatchSnapshot;
}

/** 持久化成员PATCH的完整授权目标，恢复时不依赖原HTTP请求体。 */
export interface MembershipPatchSnapshot {
  readonly sourceState: 'ACTIVE' | 'REVOKED';
  readonly destinationSubjectId: string;
  readonly destinationExpectedVersion: number;
  readonly destinationState: 'ACTIVE' | 'REVOKED' | null;
  readonly requestedState: 'ACTIVE' | 'REVOKED';
}

export interface SubjectSecurityTarget {
  readonly kind: 'SUBJECT';
  readonly targetId: string;
  readonly expectedVersion: number;
}

export interface SessionSecurityTarget {
  readonly kind: 'SESSION';
  readonly targetId: string;
  readonly expectedVersion: number;
}

export interface GrantSecurityTarget {
  readonly kind: 'GRANT';
  readonly targetId: string;
  readonly expectedVersion: number;
  readonly requestId?: string;
  readonly intentOperation?: 'GRANT_PATCH';
  readonly patch?: GrantPatchSnapshot;
}

/** 持久化在GRANT_PATCH intent中的完整目标快照，恢复时不依赖原HTTP请求体。 */
export interface GrantPatchSnapshot {
  readonly sourceTenantId: string;
  readonly targetTenantId: string;
  readonly subjectId: string;
  readonly resource: string;
  readonly actions: readonly string[];
  readonly includeDescendants: boolean;
  readonly expiresAt: string;
}

export interface TenantSecurityTarget {
  readonly kind: 'TENANT';
  readonly targetId: string;
  readonly expectedVersion: number;
  readonly intentState?: 'PENDING' | 'BLOCKED_AUTH' | 'CONFLICT' | 'COMPLETE' | 'CANCELLED';
  readonly intentOperation?: 'SUBTREE_MOVE' | 'TENANT_PURGE';
  readonly moveCommand?: TenantMoveCommandSnapshot;
}

export interface TenantMoveGrantDeltaEntry {
  readonly grantId: string;
  readonly subjectId: string;
  readonly resource: string;
  readonly action: string;
  readonly movedTarget: string;
}

export interface TenantMoveCommandSnapshot {
  readonly sourceParentId: string;
  readonly sourceVersion: number;
  readonly newParentId: string;
  readonly planHash: string;
  readonly targetVersion: number;
  readonly treeVersion: number;
  readonly evaluatedAt: string;
  readonly grantVersions: readonly { readonly id: string; readonly version: number }[];
  readonly addedDelta: readonly TenantMoveGrantDeltaEntry[];
  readonly removedDelta: readonly TenantMoveGrantDeltaEntry[];
}

export type SecurityChangeTarget = MembershipSecurityTarget | SubjectSecurityTarget | SessionSecurityTarget | GrantSecurityTarget | TenantSecurityTarget;

export interface SecurityChangeResult<T> {
  readonly intentId: string;
  readonly status: 'PENDING' | 'COMPLETE';
  readonly requestId?: string;
  readonly value?: T;
}
