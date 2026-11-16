import type { AccessGrant, GrantAuthority } from '../model/access-grant.js';
import type { BusinessScope } from '../model/identity.js';
import { TenantError } from '../model/error.js';
export function assertGrantAuthority(issuerId: string, grant: AccessGrant, authority: GrantAuthority, now: number): void {
  const start = Date.parse(grant.validFrom); const end = Date.parse(grant.expiresAt); const ceiling = Date.parse(authority.maxExpiresAt);
  const allowedActions = Object.hasOwn(authority.resourceActions, grant.resource) ? authority.resourceActions[grant.resource] : undefined;
  if (!Number.isFinite(now) || !Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(ceiling) || start >= end || end <= now || end > ceiling || !authority.allowedTargets.includes(grant.targetTenantId) || (grant.includeDescendants && !authority.includeDescendants) || (grant.subjectId === issuerId && !authority.allowSelfGrant) || !grant.resource || grant.resource === '*' || !grant.subjectId || grant.actions.length === 0 || new Set(grant.actions).size !== grant.actions.length || grant.actions.some(action => typeof action !== 'string' || !action || action.trim() !== action || action === '*' || !allowedActions?.includes(action))) throw new TenantError('FORBIDDEN');
}
// 这里只判定显式grant范围；租户状态、可信身份和副作用许可由运行适配器继续校验。
export function hasBusinessGrant(grants: readonly AccessGrant[], subjectId: string, scope: BusinessScope, currentAncestors: readonly string[], now: number): boolean {
  if (!Number.isFinite(now)) return false;
  return grants.some(grant => grant.state === 'ACTIVE' && grant.subjectId === subjectId && grant.resource === scope.resource && grant.actions.includes(scope.action) && Date.parse(grant.validFrom) <= now && now < Date.parse(grant.expiresAt) && (grant.targetTenantId === scope.targetTenantId || (grant.includeDescendants && currentAncestors.includes(grant.targetTenantId))));
}
