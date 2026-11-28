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
  async create(credential: unknown, selectedTenantId: string | null): Promise<TrustedTenantContext> {
    if (selectedTenantId !== null && !isCanonicalTenantId(selectedTenantId)) {
      throw new TenantError('INVALID_INPUT');
    }
    const identity = await this.identities.verifyIdentity(credential);
    if (selectedTenantId !== null) await this.eligibility.assertCanSelect(identity, selectedTenantId);
    const context = Object.freeze({ ...identity, selectedTenantId, [contextBrand]: true as const });
    trusted.add(context);
    return context;
  }
}
function isCanonicalTenantId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}
export function assertTrustedContext(context: TenantContext): asserts context is TrustedTenantContext {
  if (!context || !trusted.has(context)) throw new TenantError('UNTRUSTED_CONTEXT');
}
/** 为异步工作创建仍可由持久层验证来源的不可变身份快照。 */
export function snapshotTrustedTenantContext(context: TenantContext): TrustedTenantContext {
  assertTrustedContext(context);
  const snapshot = Object.freeze({ ...context, [contextBrand]: true as const });
  trusted.add(snapshot);
  return snapshot;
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
