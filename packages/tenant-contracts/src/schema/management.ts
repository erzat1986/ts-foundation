import { z } from 'zod';

const id = z.string().trim().min(1).max(128);
const optionalText = z.string().max(500).nullable().optional();
const optionalDescription = z.string().max(2_000).nullable().optional();
const safeThirdMapping = z.strictObject({
  id,
  tenantId: id,
  systemCode: id,
  systemName: optionalText,
  parameterName: optionalText,
  externalTenantId: optionalText,
  externalTenantCode: optionalText,
  externalTenantName: optionalText,
  description: optionalDescription,
  secretConfigured: z.boolean().optional(),
  state: z.enum(['ACTIVE', 'INACTIVE']),
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).superRefine((mapping, context) => {
  if (mapping.state === 'ACTIVE' && (typeof mapping.externalTenantId !== 'string' || !mapping.externalTenantId.trim() || mapping.secretConfigured === undefined)) {
    context.addIssue({ code: 'custom', message: 'ACTIVE mappings require an externalTenantId and known secretConfigured state' });
  }
});

export const thirdMappingViewSchema = z.strictObject({
  sourceTenantId: id,
  mapping: safeThirdMapping,
}).refine(view => view.sourceTenantId === view.mapping.tenantId, 'sourceTenantId must match the mapping tenant');

export type ThirdMappingView = z.infer<typeof thirdMappingViewSchema>;

const thirdMappingFields = {
  tenantId: id,
  systemCode: id,
  systemName: optionalText,
  parameterName: optionalText,
  externalTenantId: z.string().trim().min(1).max(500),
  externalTenantCode: optionalText,
  externalTenantName: optionalText,
  description: optionalDescription,
};
export const thirdMappingCreateSchema = z.strictObject(thirdMappingFields);
export const thirdMappingUpdateSchema = z.strictObject({ ...thirdMappingFields, externalTenantId: z.string().trim().min(1).max(500).optional(), expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
export const thirdMappingDisableSchema = z.strictObject({ tenantId: id, systemCode: id, expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
export type ThirdMappingCreate = z.infer<typeof thirdMappingCreateSchema>;
export type ThirdMappingUpdate = z.infer<typeof thirdMappingUpdateSchema>;

const registryBase = { parentId: id.nullable(), name: z.string().trim().min(1).max(200), orderKey: id, expectedTreeVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) };
const registryNullableText = z.string().trim().min(1).max(2000).nullable();
const registryDescription = registryNullableText;
export const registryModuleCreateSchema = z.strictObject({ ...registryBase, code: z.string().trim().min(1).max(500).nullable(), serviceName: z.string().trim().min(1).max(500).nullable(), description: registryDescription });
export const registryResourceCreateSchema = z.strictObject({ ...registryBase, code: z.string().trim().min(1).max(500).nullable().optional(), clientType: z.string().trim().min(1).max(500).nullable(), resType: z.string().trim().min(1).max(500).nullable(), pagePath: z.string().trim().min(1).max(2000).nullable(), icon: z.string().trim().min(1).max(500).nullable(), glyph: z.string().trim().min(1).max(500).nullable(), description: registryDescription });
export const registryDatasourceGroupCreateSchema = z.strictObject({ ...registryBase, description: registryDescription });
const poolPolicySchema = z.strictObject({
  maxPoolSize: z.number().int().positive().max(1_000).optional(),
  minIdle: z.number().int().nonnegative().max(1_000).optional(),
  maxLifetimeMs: z.number().int().nonnegative().max(2_592_000_000).optional(),
  idleTimeoutMs: z.number().int().nonnegative().max(2_592_000_000).optional(),
  connectionTimeoutMs: z.number().int().positive().max(300_000).optional(),
}).superRefine((policy, ctx) => {
  if (policy.minIdle !== undefined && policy.maxPoolSize !== undefined && policy.minIdle > policy.maxPoolSize) ctx.addIssue({ code: 'custom', message: 'minIdle must not exceed maxPoolSize' });
});
export const registryDatasourceSourceCreateSchema = z.strictObject({ ...registryBase, adapterType: id, poolPolicy: poolPolicySchema.optional(), description: registryDescription });
const datasourceBindingFields = {
  tenantId: id,
  moduleId: id,
  alias: id,
  sourceId: id.nullable(),
  fallbackOrder: z.enum(['TENANT_FIRST', 'MODULE_FIRST']),
  isDefault: z.boolean(),
  buildState: z.number().int().min(-2_147_483_648).max(2_147_483_647).nullable(),
  poolPolicyOverride: poolPolicySchema.optional(),
};
export const datasourceBindingCreateSchema = z.strictObject(datasourceBindingFields);
export const datasourceBindingUpdateSchema = z.strictObject({
  ...datasourceBindingFields,
  bindingId: id,
  expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const datasourceBindingDisableSchema = z.strictObject({
  tenantId: id,
  bindingId: id,
  expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const datasourceBindingViewSchema = z.strictObject({
  id,
  ...datasourceBindingFields,
  state: z.enum(['ACTIVE', 'INACTIVE', 'DELETED']),
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  matchedRule: z.enum(['EXACT', 'TENANT_DEFAULT', 'MODULE_DEFAULT']).optional(),
});
const registryUpdateBase = {
  id,
  parentId: id.nullable().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  orderKey: id.optional(),
  state: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  expectedNodeVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  expectedTreeVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
};
const registryModuleUpdateFields = {
  code: z.string().trim().min(1).max(500).nullable().optional(),
  serviceName: z.string().trim().min(1).max(500).nullable().optional(),
};
const registryResourceUpdateFields = {
  code: z.string().trim().min(1).max(500).nullable().optional(),
  clientType: z.string().trim().min(1).max(500).nullable().optional(),
  resType: z.string().trim().min(1).max(500).nullable().optional(),
  pagePath: z.string().trim().min(1).max(2_000).nullable().optional(),
  icon: z.string().trim().min(1).max(500).nullable().optional(),
  glyph: z.string().trim().min(1).max(500).nullable().optional(),
};
const registryDatasourceUpdateFields = { adapterType: id.optional(), poolPolicy: poolPolicySchema.optional() };
const hasRegistryUpdate = (value: Record<string, unknown>) =>
  Object.keys(value).some(key => !['id', 'expectedNodeVersion', 'expectedTreeVersion'].includes(key));

export const registryCommonUpdateSchema = z.strictObject(registryUpdateBase).refine(hasRegistryUpdate);
export const registryModuleUpdateSchema = z.strictObject({ ...registryUpdateBase, ...registryModuleUpdateFields }).refine(hasRegistryUpdate);
export const registryResourceUpdateSchema = z.strictObject({ ...registryUpdateBase, ...registryResourceUpdateFields }).refine(hasRegistryUpdate);
export const registryDatasourceUpdateSchema = z.strictObject({ ...registryUpdateBase, ...registryDatasourceUpdateFields }).refine(hasRegistryUpdate);
export const registryUpdateSchema = z.union([
  registryCommonUpdateSchema,
  registryModuleUpdateSchema,
  registryResourceUpdateSchema,
  registryDatasourceUpdateSchema,
]);
export const registryDeleteSchema = z.strictObject({ id, expectedNodeVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), expectedTreeVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
