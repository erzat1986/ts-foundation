import type { VerifiedIdentity } from '../model/identity.js';
import type { IdentityAdapter } from '../ports/index.js';
import { TenantError } from '../model/error.js';
export class IdentityService {
  constructor(private readonly adapter: IdentityAdapter) {}
  async verifyIdentity(credential: unknown): Promise<VerifiedIdentity> {
    const identity = await this.adapter.verify(credential);
    if (!identity || typeof identity.subjectId !== 'string' || !identity.subjectId || typeof identity.sessionRef !== 'string' || !identity.sessionRef || !Number.isSafeInteger(identity.identityVersion) || identity.identityVersion < 1 || typeof identity.verifiedAt !== 'string' || !Number.isFinite(Date.parse(identity.verifiedAt))) throw new TenantError('UNAUTHENTICATED');
    return Object.freeze({ subjectId: identity.subjectId, sessionRef: identity.sessionRef, identityVersion: identity.identityVersion, verifiedAt: new Date(identity.verifiedAt).toISOString() });
  }
}
