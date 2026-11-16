import { z } from 'zod';
// CLEAR与SET(null)不同：前者阻断继承，后者保留显式JSON值。
export const configValueSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('SET'), value: z.json() }),
  z.strictObject({ mode: z.literal('CLEAR') }),
]);
export type ConfigValueInput = z.infer<typeof configValueSchema>;
