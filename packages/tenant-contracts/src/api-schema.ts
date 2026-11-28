import { z } from 'zod';
import { tenantApiOpenApi } from './api-contract.js';

export type ApiJsonSchema = Record<string, unknown>;
type JsonSchema = ApiJsonSchema;
const schemas = tenantApiOpenApi.components.schemas as Record<string, JsonSchema>;
const object = (value: unknown): value is JsonSchema => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Runtime validators are derived from the same JSON Schema objects exported as OpenAPI. */
export function apiSchemaToZod(schema: JsonSchema, stack: readonly string[] = [], applyDefault = true): z.ZodType {
  const ref = schema.$ref;
  if (typeof ref === 'string') {
    const name = ref.replace('#/components/schemas/', '');
    if (!ref.startsWith('#/components/schemas/') || !schemas[name]) throw new Error(`Unsupported API schema reference: ${ref}`);
    if (stack.includes(name)) throw new Error(`Recursive API schema is not supported: ${name}`);
    return apiSchemaToZod(schemas[name]!, [...stack, name], applyDefault);
  }

  const alternatives = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(alternatives)) {
    const items = alternatives.map(item => schemaValueToZod(item, stack, applyDefault));
    if (items.length < 2) throw new Error('API union schema requires at least two alternatives');
    const union = z.union(items as [z.ZodType, z.ZodType, ...z.ZodType[]]);
    if (Array.isArray(schema.oneOf)) return union.superRefine((value, ctx) => {
      const matches = items.filter(item => item.safeParse(value).success).length;
      if (matches !== 1) ctx.addIssue({ code: 'custom', message: 'Value must match exactly one API schema alternative' });
    });
    return union;
  }
  if (Array.isArray(schema.allOf)) {
    const baseSchema = { ...schema };
    delete baseSchema.allOf;
    let result = apiSchemaToZod(baseSchema, stack, applyDefault);
    for (const clause of schema.allOf) {
      if (!object(clause) && typeof clause !== 'boolean') throw new Error('Invalid API allOf alternative');
      if (object(clause) && ('if' in clause || 'then' in clause)) result = withConditional(result, clause, stack);
      else result = z.intersection(result, schemaValueToZod(clause, stack, applyDefault));
    }
    return result;
  }
  if ('const' in schema) return z.literal(schema.const as never);
  if (Array.isArray(schema.enum)) {
    const values = schema.enum.map(value => z.literal(value as never));
    if (values.length === 0) throw new Error('API enum cannot be empty');
    if (values.length === 1) return values[0]!;
    return z.union(values as unknown as [z.ZodType, z.ZodType, ...z.ZodType[]]);
  }

  let result: z.ZodType;
  const type = schema.type;
  if (Array.isArray(type)) {
    const types = type.filter((item): item is string => typeof item === 'string');
    const nullable = types.includes('null');
    const concrete = types.filter(item => item !== 'null');
    if (concrete.length === 0 && nullable) result = z.null();
    else {
      if (concrete.length !== 1) throw new Error(`Unsupported API schema type union: ${String(type)}`);
      result = apiSchemaToZod({ ...schema, type: concrete[0] }, stack, applyDefault);
      if (nullable) result = result.nullable();
    }
  } else if (type === 'object' || object(schema.properties) || Array.isArray(schema.required)) {
    const properties = object(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === 'string') : []);
    const shape: Record<string, z.ZodType> = {};
    for (const [name, property] of Object.entries(properties)) {
      if (!object(property)) throw new Error(`Invalid API property schema: ${name}`);
      const propertySchema = apiSchemaToZod(property, stack, !required.has(name));
      shape[name] = required.has(name) ? propertySchema : propertySchema.optional();
    }
    const additional = schema.additionalProperties;
    if (additional === false) result = z.strictObject(shape);
    else if (additional === true || additional === undefined) result = z.object(shape).passthrough();
    else if (object(additional)) result = z.object(shape).catchall(apiSchemaToZod(additional, stack));
    else result = z.object(shape).passthrough();
    const undeclaredRequired = [...required].filter(name => !Object.hasOwn(properties, name));
    if (undeclaredRequired.length > 0) result = result.superRefine((value, ctx) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
      for (const name of undeclaredRequired) if (!Object.hasOwn(value, name)) ctx.addIssue({ code: 'custom', path: [name], message: 'Required by API contract' });
    });
  } else if (type === 'array') {
    if (!object(schema.items)) throw new Error('API array schema must define items');
    let array = z.array(apiSchemaToZod(schema.items, stack));
    if (typeof schema.minItems === 'number') array = array.min(schema.minItems);
    if (typeof schema.maxItems === 'number') array = array.max(schema.maxItems);
    if (schema.uniqueItems === true) array = array.superRefine((items, ctx) => {
      if (new Set(items.map(canonicalJson)).size !== items.length) ctx.addIssue({ code: 'custom', message: 'Array items must be unique' });
    });
    result = array;
  } else if (type === 'string') {
    let string: z.ZodType = schema.format === 'date-time' ? z.iso.datetime({ offset: true }) : z.string();
    const minLength = schema.minLength;
    const maxLength = schema.maxLength;
    if (typeof minLength === 'number') string = string.refine(value => typeof value === 'string' && [...value].length >= minLength);
    if (typeof maxLength === 'number') string = string.refine(value => typeof value === 'string' && [...value].length <= maxLength);
    if (typeof schema.pattern === 'string') {
      const pattern = new RegExp(schema.pattern);
      string = string.refine(value => typeof value === 'string' && pattern.test(value));
    }
    result = string;
  } else if (type === 'integer' || type === 'number') {
    let number = z.number();
    if (type === 'integer') number = number.int();
    const minimum = schema.minimum;
    const maximum = schema.maximum;
    if (typeof minimum === 'number') number = number.min(minimum);
    if (typeof maximum === 'number') number = number.max(maximum);
    result = number;
  } else if (type === 'boolean') result = z.boolean();
  else if (type === 'null') result = z.null();
  else if (type === undefined && Object.keys(schema).length === 0) result = z.json();
  else throw new Error(`Unsupported API schema type: ${String(type)}`);

  if (applyDefault && 'default' in schema) result = result.default(schema.default as never);
  return result;
}

function schemaValueToZod(value: unknown, stack: readonly string[], applyDefault: boolean): z.ZodType {
  if (value === true) return z.json();
  if (value === false) return z.never();
  if (!object(value)) throw new Error('Invalid API schema alternative');
  return apiSchemaToZod(value, stack, applyDefault);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

function withConditional(base: z.ZodType, clause: JsonSchema, stack: readonly string[]): z.ZodType {
  const condition = object(clause.if) ? clause.if : undefined;
  const then = object(clause.then) ? clause.then : {};
  const required = Array.isArray(then.required) ? then.required.filter((name): name is string => typeof name === 'string') : [];
  const forbidden = object(then.not) && Array.isArray(then.not.required)
    ? then.not.required.filter((name): name is string => typeof name === 'string') : [];
  for (const key of Object.keys(then)) if (!['required', 'not', 'properties'].includes(key)) throw new Error(`Unsupported API conditional keyword: ${key}`);
  if (Object.keys(clause).some(key => !['if', 'then'].includes(key))) throw new Error('Unsupported API conditional clause');
  return base.superRefine((value, ctx) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    if (condition && !apiConditionMatches(condition, record)) return;
    for (const key of required) if (!Object.hasOwn(record, key)) ctx.addIssue({ code: 'custom', path: [key], message: 'Required by API contract' });
    for (const key of forbidden) if (Object.hasOwn(record, key)) ctx.addIssue({ code: 'custom', path: [key], message: 'Forbidden by API contract' });
    if (object(then.properties)) for (const [key, property] of Object.entries(then.properties)) {
      if (!Object.hasOwn(record, key) || !object(property)) continue;
      if (!apiSchemaToZod(property, stack, false).safeParse(record[key]).success) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Value does not match the conditional API contract' });
      }
    }
  });
}

/** Evaluate the predicate subset used by JSON Schema `if` clauses. Unlike a Zod object,
 * `properties` does not require a property to exist and must not reject unrelated fields. */
function apiConditionMatches(schema: unknown, value: Record<string, unknown>): boolean {
  if (schema === true) return true;
  if (schema === false || !object(schema)) return false;
  if (Array.isArray(schema.required) && schema.required.some(key => typeof key !== 'string' || !Object.hasOwn(value, key))) return false;
  if (typeof schema.type === 'string' && !matchesJsonType(schema.type, value)) return false;
  if (Array.isArray(schema.type) && !schema.type.some(type => typeof type === 'string' && matchesJsonType(type, value))) return false;
  if ('const' in schema && canonicalJson(schema.const) !== canonicalJson(value)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some(candidate => canonicalJson(candidate) === canonicalJson(value))) return false;
  if (object(schema.properties)) {
    for (const [key, propertySchema] of Object.entries(schema.properties)) {
      if (!Object.hasOwn(value, key)) continue;
      if (object(propertySchema) && !apiConditionMatchesValue(propertySchema, value[key])) return false;
      if (propertySchema === false) return false;
    }
  }
  if (Array.isArray(schema.allOf) && !schema.allOf.every(part => apiConditionMatches(part, value))) return false;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(part => apiConditionMatches(part, value))) return false;
  if ('not' in schema && object(schema.not) && apiConditionMatches(schema.not, value)) return false;
  return true;
}

function apiConditionMatchesValue(schema: unknown, value: unknown): boolean {
  if (schema === true) return true;
  if (schema === false) return false;
  if (!object(schema)) return false;
  if ('const' in schema && canonicalJson(schema.const) !== canonicalJson(value)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some(candidate => canonicalJson(candidate) === canonicalJson(value))) return false;
  if (typeof schema.type === 'string' && !matchesJsonType(schema.type, value)) return false;
  if (Array.isArray(schema.type) && !schema.type.some(type => typeof type === 'string' && matchesJsonType(type, value))) return false;
  return true;
}

function matchesJsonType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'null': return value === null;
    default: return false;
  }
}

export function apiComponentSchema(name: string): z.ZodType {
  const schema = schemas[name];
  if (!schema) throw new Error(`Unknown API component schema: ${name}`);
  return apiSchemaToZod(schema, [name]);
}

export function apiJsonSchema(schema: JsonSchema): z.ZodType {
  return apiSchemaToZod(schema);
}
