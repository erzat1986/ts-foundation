export interface AccessGrant {
  readonly id: string; readonly subjectId: string; readonly targetTenantId: string;
  readonly resource: string; readonly actions: readonly string[]; readonly includeDescendants: boolean;
  readonly validFrom: string; readonly expiresAt: string; readonly state: 'ACTIVE' | 'REVOKED'; readonly version: number;
}
export interface AccessGrantPage {
  readonly items: readonly AccessGrant[];
  readonly nextCursor: string | null;
}
export interface GrantAuthority {
  readonly allowedTargets: readonly string[];
  readonly resourceActions: Readonly<Record<string, readonly string[]>>;
  readonly includeDescendants: boolean;
  readonly maxExpiresAt: string;
  readonly allowSelfGrant: boolean;
}
