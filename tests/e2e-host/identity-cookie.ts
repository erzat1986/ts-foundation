import type { VerifiedIdentity } from '@ts-foundation/tenant-core';
import type { TrustedTenantContext } from '@ts-foundation/tenant-runtime-node';
import { TenantError } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import type { Pool } from 'pg';
import { PgManagementPolicy, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';

export const E2E_SESSION_COOKIE = 'tenant_e2e_session';
export type E2ESecretPurpose = 'CONFIG' | 'DATA_SOURCE' | 'THIRD_PARTY_MAPPING';
export type E2ESecretRefs = Readonly<Record<E2ESecretPurpose, string>>;
const E2E_SECRET_PURPOSES: readonly E2ESecretPurpose[] = ['CONFIG', 'DATA_SOURCE', 'THIRD_PARTY_MAPPING'];

export interface E2ERequestIdentity {
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

export interface E2EIdentityRuntime {
  verify(request: E2ERequestIdentity): Promise<TrustedTenantContext>;
  session(request: E2ERequestIdentity): Promise<{ readonly displayName: string; readonly currentTenantId: string } | null>;
  signIn(profile?: string): Promise<{ readonly cookieValue: string; readonly currentTenantId: string }>;
  signOut(request: E2ERequestIdentity): Promise<void>;
  selectTenant(request: E2ERequestIdentity, tenantId: string): Promise<void>;
  selectSecretRef(request: E2ERequestIdentity, purpose: E2ESecretPurpose): Promise<string>;
}

export function createE2EHostIdentity(pool: Pool, input: {
  readonly subjectId: string;
  readonly initialTenantId: string;
  readonly secretRefs: E2ESecretRefs;
  /** 固定的本地测试身份白名单；请求只能选择名称，不能提交主体或租户 ID。 */
  readonly profiles?: Readonly<Record<string, { readonly subjectId: string; readonly initialTenantId: string }>>;
}): E2EIdentityRuntime {
  const configuredRefs = E2E_SECRET_PURPOSES.map(purpose => input.secretRefs[purpose]);
  if (configuredRefs.some(ref => typeof ref !== 'string' || !ref.trim()) || new Set(configuredRefs).size !== E2E_SECRET_PURPOSES.length) {
    throw new Error('E2E_SECRET_REFS_MUST_BE_PURPOSE_SPECIFIC');
  }
  const identity = new PgSessionIdentityAdapter(pool);
  const management = new PgManagementPolicy(pool);
  // This test-only adapter lives for one local E2E host run; a host restart ends that disposable selection state.
  const selectedTenantByCredential = new Map<string, { tenantId: string; expiresAt: number }>();
  const storeSessionSelection = (credential: string, tenantId: string) => {
    const now = Date.now();
    for (const [entryCredential, session] of selectedTenantByCredential) if (session.expiresAt <= now) selectedTenantByCredential.delete(entryCredential);
    while (selectedTenantByCredential.size >= 10_000) {
      const oldest = selectedTenantByCredential.keys().next().value;
      if (oldest === undefined) break;
      selectedTenantByCredential.delete(oldest);
    }
    selectedTenantByCredential.set(credential, { tenantId, expiresAt: now + 30 * 60_000 });
  };
  const contexts = new TenantContextFactory(identity, {
    async assertCanSelect(verified: VerifiedIdentity, tenantId: string) {
      const exists = await pool.query('SELECT 1 FROM foundation.tenant WHERE id=$1', [tenantId]);
      if (exists.rowCount !== 1) throw new TenantError('NOT_FOUND');
      await management.checkManagement({ ...verified, selectedTenantId: tenantId }, tenantId, 'tenant:read');
    },
  });
  const credentialFor = (request: E2ERequestIdentity): string => {
    const header = request.headers.cookie;
    const cookieHeader = typeof header === 'string' ? header : header?.join(';') ?? '';
    const matches = cookieHeader.split(';').map(part => part.trim()).filter(part => part.startsWith(`${E2E_SESSION_COOKIE}=`));
    if (matches.length !== 1) throw new Error('E2E_SESSION_UNAUTHENTICATED');
    const value = matches[0]!.slice(E2E_SESSION_COOKIE.length + 1);
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('E2E_SESSION_UNAUTHENTICATED');
    return value;
  };
  const contextFor = async (credential: string) => {
    const session = selectedTenantByCredential.get(credential);
    if (!session || session.expiresAt <= Date.now()) {
      selectedTenantByCredential.delete(credential);
      throw new Error('E2E_SESSION_UNAUTHENTICATED');
    }
    return contexts.create(credential, session.tenantId);
  };

  return {
    async verify(request) { return contextFor(credentialFor(request)); },
    async session(request) {
      try {
        const credential = credentialFor(request);
        const actor = await contextFor(credential);
        return { displayName: actor.subjectId, currentTenantId: actor.selectedTenantId! };
      } catch (error) {
        if (error instanceof TenantError && error.code === 'UNAUTHENTICATED'
          || error instanceof Error && error.message === 'E2E_SESSION_UNAUTHENTICATED') return null;
        throw error;
      }
    },
    async signIn(profile) {
      const selectedIdentity = profile === undefined
        ? input
        : input.profiles?.[profile];
      if (!selectedIdentity) throw new TenantError('UNAUTHENTICATED');
      const cookieValue = await identity.issueSession(selectedIdentity.subjectId, 30 * 60_000);
      const actor = await contexts.create(cookieValue, selectedIdentity.initialTenantId);
      storeSessionSelection(cookieValue, actor.selectedTenantId!);
      return { cookieValue, currentTenantId: actor.selectedTenantId! };
    },
    async signOut(request) {
      const credential = credentialFor(request);
      const actor = await contextFor(credential);
      await pool.query('UPDATE foundation.identity_subject SET session_version=session_version+1 WHERE id=$1', [actor.subjectId]);
      selectedTenantByCredential.delete(credential);
    },
    async selectTenant(request, tenantId) {
      const credential = credentialFor(request);
      const actor = await contexts.create(credential, tenantId);
      storeSessionSelection(credential, actor.selectedTenantId!);
    },
    async selectSecretRef(request, purpose) {
      await contextFor(credentialFor(request));
      if (!['CONFIG', 'DATA_SOURCE', 'THIRD_PARTY_MAPPING'].includes(purpose)) throw new Error('E2E_SECRET_PURPOSE_INVALID');
      return input.secretRefs[purpose];
    },
  };
}
