import { createHash } from 'node:crypto';
import type { TenantMovePlanHasher as TenantMovePlanHasherPort } from '@ts-foundation/tenant-core';

/** Node adapter for the versioned move-plan digest; the core stays runtime-independent. */
export class TenantMovePlanHasher implements TenantMovePlanHasherPort {
  async hash(canonicalPlan: string): Promise<string> {
    if (!/^tenant-move-plan:v[12]\n/.test(canonicalPlan)) throw new TypeError('Unsupported tenant move plan encoding');
    return createHash('sha256').update(canonicalPlan, 'utf8').digest('hex');
  }
}
