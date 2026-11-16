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

export interface SessionSecurityTarget {
  readonly kind: 'SESSION';
  readonly targetId: string;
  readonly expectedVersion: number;
}

export interface GrantSecurityTarget {
  readonly kind: 'GRANT';
  readonly targetId: string;
  readonly expectedVersion: number;
}

export type SecurityChangeTarget = MembershipSecurityTarget | SubjectSecurityTarget | SessionSecurityTarget | GrantSecurityTarget;

export interface SecurityChangeResult<T> {
  readonly intentId: string;
  readonly status: 'PENDING' | 'COMPLETE';
  readonly value?: T;
}
