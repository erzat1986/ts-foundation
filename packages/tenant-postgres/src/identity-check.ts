import type { VerifiedIdentity } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';
export async function requireIdentity(query: TransactionQuery, identity: VerifiedIdentity): Promise<void> {
  const result = await query('SELECT 1 FROM foundation.identity_session s JOIN foundation.identity_subject i ON i.id=s.subject_id WHERE s.id::text=$1 AND i.id=$2 AND i.enabled AND i.session_version=$3 AND s.session_version=i.session_version AND s.expires_at>clock_timestamp() FOR SHARE OF s,i', [identity.sessionRef,identity.subjectId,identity.identityVersion]);
  if (result.rowCount !== 1) throw new TenantError('UNAUTHENTICATED');
}
