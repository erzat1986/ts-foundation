import { z } from 'zod';
const id = z.string().trim().min(1).max(128);
const name = z.string().trim().min(1).max(200);
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const tenantCreateSchema = z.strictObject({
  name,
  parentId: id.nullable(),
  isolationMode: z.enum(['SHARED', 'DEDICATED']),
});
// 状态、层级与授权通过专用用例修改，不允许混入元数据PATCH。
export const tenantPatchSchema = z.strictObject({
  name: name.optional(),
  expectedVersion: version,
});
export type TenantCreateInput = z.infer<typeof tenantCreateSchema>;
export type TenantPatchInput = z.infer<typeof tenantPatchSchema>;
