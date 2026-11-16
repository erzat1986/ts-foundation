import { AsyncLocalStorage } from 'node:async_hooks';
import { IdentityService, TenantError } from '@ts-foundation/tenant-core';
import type { IdentityAdapter, TenantContext, VerifiedIdentity } from '@ts-foundation/tenant-core';
const contextBrand: unique symbol = Symbol('trusted-tenant-context');
export interface TrustedTenantContext extends TenantContext { readonly [contextBrand]: true; }
const trusted = new WeakSet<object>();
const storage = new AsyncLocalStorage<TrustedTenantContext>();
export interface TenantEligibility { assertCanSelect(identity: VerifiedIdentity, tenantId: string): Promise<void>; }
export class TenantContextFactory {
  private readonly identities: IdentityService;
  constructor(adapter: IdentityAdapter, private readonly eligibility: TenantEligibility) { this.identities = new IdentityService(adapter); }
  async create(credential: unknown, selectedTenantId: string): Promise<TrustedTenantContext> {
    if (!selectedTenantId || selectedTenantId.length > 128) throw new TenantError('INVALID_INPUT');
    const identity = await this.identities.verifyIdentity(credential);
    await this.eligibility.assertCanSelect(identity, selectedTenantId);
    const context = Object.freeze({ ...identity, selectedTenantId, [contextBrand]: true as const });
    trusted.add(context);
    return context;
  }
}
export function assertTrustedContext(context: TenantContext): asserts context is TrustedTenantContext {
  if (!context || !trusted.has(context)) throw new TenantError('UNTRUSTED_CONTEXT');
}
export function runWithTenantContext<T>(context: TrustedTenantContext, work: () => T): T {
  assertTrustedContext(context);
  return storage.run(context, work);
}
export function currentTenantContext(): TrustedTenantContext {
  const context = storage.getStore();
  if (!context) throw new TenantError('MISSING_CONTEXT');
  return context;
}
