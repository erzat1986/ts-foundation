export interface MembershipSecurityTarget {
  readonly kind: 'MEMBERSHIP';
  readonly targetId: string;
  readonly subjectId: string;
  readonly expectedVersion: number;
}

export interface SubjectSecurityTarget {
  readonly kind: 'SUBJECT';
  readonly targetId: string;
  readonly expectedVersion: number;
}

export type SecurityChangeTarget = MembershipSecurityTarget | SubjectSecurityTarget;

export interface SecurityChangeResult<T> {
  readonly intentId: string;
  readonly status: 'PENDING' | 'COMPLETE';
  readonly value?: T;
}
