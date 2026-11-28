import { randomUUID } from 'node:crypto';

/** Browser fixtures shared by the seed process and the Playwright worker. */
export interface TenantE2EFixtures {
  CREATE_PARENT_ID: string;
  TENANT_SEARCH: string;
  MOVE_TENANT_ID: string;
  MOVE_TARGET_PARENT_ID: string;
  E10_MOVE_TENANT_ID: string;
  E10_MOVE_TARGET_PARENT_ID: string;
  MEMBER_TENANT_ID: string;
  MEMBER_SUBJECT_PREFIX: string;
  GRANT_TENANT_ID: string;
  GRANT_SUBJECT_ID: string;
  GRANT_TARGET_ID: string;
  GRANT_RESOURCE: string;
  GRANT_ACTION: string;
  CONFIG_TENANT_ID: string;
  CONFIG_GROUP_ID: string;
  CONFIG_NAME: string;
  CONFIG_NAMESPACE: string;
  CONFIG_KEY: string;
  ROUTE_TENANT_ID: string;
  SECRET_CANARY: string;
  FAILED_JOB_ID: string;
  PURGE_TENANT_ID: string;
  AUDIT_TENANT_ID: string;
  AUDIT_ACTION: string;
  SCOPE_SWITCH_SOURCE_ID: string;
  SCOPE_SWITCH_TARGET_ID: string;
  SCOPE_SWITCH_SEARCH: string;
  SCOPE_SWITCH_UNAUTHORIZED_ID: string;
}

export const tenantE2EFixtureKeys = Object.freeze([
  'CREATE_PARENT_ID', 'TENANT_SEARCH', 'MOVE_TENANT_ID', 'MOVE_TARGET_PARENT_ID',
  'E10_MOVE_TENANT_ID', 'E10_MOVE_TARGET_PARENT_ID', 'MEMBER_TENANT_ID', 'MEMBER_SUBJECT_PREFIX',
  'GRANT_TENANT_ID', 'GRANT_SUBJECT_ID', 'GRANT_TARGET_ID', 'GRANT_RESOURCE', 'GRANT_ACTION',
  'CONFIG_TENANT_ID', 'CONFIG_GROUP_ID', 'CONFIG_NAME', 'CONFIG_NAMESPACE', 'CONFIG_KEY', 'ROUTE_TENANT_ID',
  'SECRET_CANARY', 'FAILED_JOB_ID', 'PURGE_TENANT_ID', 'AUDIT_TENANT_ID',
  'AUDIT_ACTION', 'SCOPE_SWITCH_SOURCE_ID', 'SCOPE_SWITCH_TARGET_ID', 'SCOPE_SWITCH_SEARCH', 'SCOPE_SWITCH_UNAUTHORIZED_ID',
] as const satisfies readonly (keyof TenantE2EFixtures)[]);

/** This marker is deliberately public test data, never a credential or secret. */
export const tenantE2ENonSecretKeys = Object.freeze(['SECRET_CANARY'] as const);

export function createTenantE2EFixtures(runId: string = randomUUID()): TenantE2EFixtures {
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(runId)) throw new Error('TENANT_E2E_RUN_ID_INVALID');
  const tenantId = () => randomUUID();
  const marker = (name: string) => `e2e-${name}-${runId}`;
  return {
    CREATE_PARENT_ID: tenantId(),
    TENANT_SEARCH: marker('directory-search'),
    MOVE_TENANT_ID: tenantId(),
    MOVE_TARGET_PARENT_ID: tenantId(),
    E10_MOVE_TENANT_ID: tenantId(),
    E10_MOVE_TARGET_PARENT_ID: tenantId(),
    MEMBER_TENANT_ID: tenantId(),
    MEMBER_SUBJECT_PREFIX: marker('member'),
    GRANT_TENANT_ID: tenantId(),
    GRANT_SUBJECT_ID: marker('grant-subject'),
    GRANT_TARGET_ID: tenantId(),
    GRANT_RESOURCE: marker('resource'),
    GRANT_ACTION: marker('action'),
    CONFIG_TENANT_ID: tenantId(),
    CONFIG_GROUP_ID: tenantId(),
    CONFIG_NAME: marker('config'),
    CONFIG_NAMESPACE: marker('namespace'),
    CONFIG_KEY: marker('key'),
    ROUTE_TENANT_ID: tenantId(),
    SECRET_CANARY: marker('public-secret-canary'),
    FAILED_JOB_ID: tenantId(),
    PURGE_TENANT_ID: tenantId(),
    AUDIT_TENANT_ID: tenantId(),
    AUDIT_ACTION: marker('audit-action'),
    SCOPE_SWITCH_SOURCE_ID: tenantId(),
    SCOPE_SWITCH_TARGET_ID: tenantId(),
    SCOPE_SWITCH_SEARCH: 'scope',
    SCOPE_SWITCH_UNAUTHORIZED_ID: tenantId(),
  };
}

export function tenantE2EFixtureEnvironment(fixtures: TenantE2EFixtures): Record<string, string> {
  return Object.fromEntries(tenantE2EFixtureKeys.map(key => [`TENANT_E2E_${key}`, fixtures[key]]));
}
