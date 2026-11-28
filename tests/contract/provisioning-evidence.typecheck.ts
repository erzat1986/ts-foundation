import type { PgProvisioningCreateEvidence, PgTenantDatabaseProviderOptions } from '../../packages/tenant-postgres/src/index.js';

type ResolverEvidence = Awaited<ReturnType<NonNullable<PgTenantDatabaseProviderOptions['resolveCreateEvidence']>>>;
const evidence: PgProvisioningCreateEvidence = null as unknown as ResolverEvidence;
void evidence;
