import type { PutProvisioningPlanCommand, ProvisioningRouteTarget, ProvisioningTargetKind } from '../model/provisioning-plan.js';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const COMMAND_KEYS = ['tenantId', 'expectedVersion', 'targetKind', 'providerId', 'targetRef', 'migrationPolicyId', 'routes'];
const ROUTE_KEYS = ['moduleId', 'alias', 'expectedBindingVersion'];

/** 严格限制持久化合同，不接受额外字段，以免秘密或配置意外进入plan。 */
export function snapshotProvisioningPlanCommand(value: unknown): PutProvisioningPlanCommand | null {
  try {
    if (!isPlainRecord(value) || !hasExactKeys(value, COMMAND_KEYS)) return null;
    const command = value as unknown as Record<string, unknown>;
    if (!isIdentifier(command.tenantId) || !isIdentifier(command.providerId) || !isIdentifier(command.targetRef)
      || !isIdentifier(command.migrationPolicyId) || !isTargetKind(command.targetKind)
      || !(command.expectedVersion === null || isVersion(command.expectedVersion))
      || !Array.isArray(command.routes) || command.routes.length === 0 || command.routes.length > 64) return null;
    const routes: ProvisioningRouteTarget[] = [];
    const seen = new Set<string>();
    for (const item of command.routes) {
      if (!isPlainRecord(item) || !hasExactKeys(item, ROUTE_KEYS)) return null;
      const route = item as unknown as Record<string, unknown>;
      if (!isIdentifier(route.moduleId) || !isIdentifier(route.alias)
        || !(route.expectedBindingVersion === null || isVersion(route.expectedBindingVersion))) return null;
      const key = JSON.stringify([route.moduleId, route.alias]);
      if (seen.has(key)) return null;
      seen.add(key);
      routes.push(Object.freeze({ moduleId: route.moduleId, alias: route.alias, expectedBindingVersion: route.expectedBindingVersion as number | null }));
    }
    return Object.freeze({
      tenantId: command.tenantId,
      expectedVersion: command.expectedVersion as number | null,
      targetKind: command.targetKind,
      providerId: command.providerId,
      targetRef: command.targetRef,
      migrationPolicyId: command.migrationPolicyId,
      routes: Object.freeze(routes),
    });
  } catch {
    // Proxy trap等恶意对象行为也必须收敛成可预期的领域输入错误。
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key));
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

function isVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isTargetKind(value: unknown): value is ProvisioningTargetKind {
  return value === 'CREATE_NEW' || value === 'ADOPT_EXISTING';
}
