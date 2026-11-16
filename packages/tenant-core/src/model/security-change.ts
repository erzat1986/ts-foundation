export interface MembershipSecurityTarget {
  readonly kind: 'MEMBERSHIP';
  readonly targetId: string;
  readonly subjectId: string;
  readonly expectedVersion: number;
}

export interface SecurityChangeResult<T> {
  readonly intentId: string;
  readonly status: 'PENDING' | 'COMPLETE';
  readonly value?: T;
}
