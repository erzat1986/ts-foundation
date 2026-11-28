import type { TenantId } from './tenant.js';

export interface TenantMoveConfigCandidate {
  readonly tenantId: TenantId | null;
  readonly nodeId: string;
  readonly namespace: string;
  readonly key: string;
  readonly version: number;
  readonly secretConfigured: boolean;
}

export interface TenantMoveAdministratorCandidate {
  readonly grantId: string;
  readonly subjectId: string;
  readonly scopeTenantId: TenantId;
  readonly actions: readonly string[];
  readonly version: number;
}

export interface TenantMoveImpactData {
  /** Tenant ancestors that remain inside the moved subtree, nearest first. */
  readonly internalAncestors: readonly { readonly tenantId: TenantId; readonly ancestorTenantId: TenantId; readonly depth: number }[];
  /** Tenant ancestors outside the moved subtree, ordered from nearest to root. */
  readonly oldExternalAncestors: readonly TenantId[];
  readonly newExternalAncestors: readonly TenantId[];
  readonly configCandidates: readonly TenantMoveConfigCandidate[];
  readonly administrators: readonly TenantMoveAdministratorCandidate[];
}

export interface TenantMoveConfigSourceSnapshot {
  readonly scope: 'NONE' | 'PLATFORM' | 'TENANT';
  readonly tenantId: TenantId | null;
  /** Internal plan evidence; never projected by the public API. */
  readonly nodeId: string | null;
  readonly version: number | null;
  readonly secretConfigured: boolean;
}

export interface TenantMoveConfigChange {
  readonly tenantId: TenantId;
  readonly namespace: string;
  readonly key: string;
  readonly before: TenantMoveConfigSourceSnapshot;
  readonly after: TenantMoveConfigSourceSnapshot;
}

export interface TenantMoveAdministratorChange {
  readonly grantId: string;
  readonly subjectId: string;
  readonly scopeTenantId: TenantId;
  readonly actions: readonly string[];
  readonly version: number;
  readonly direction: 'EXPANDS' | 'CONTRACTS';
  readonly affectedTenantCount: number;
}

export interface TenantMoveImpactSnapshot {
  readonly configurationChanges: readonly TenantMoveConfigChange[];
  readonly administratorChanges: readonly TenantMoveAdministratorChange[];
}
