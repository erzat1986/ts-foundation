import { apiJsonSchema } from './api-schema.js';
import { tenantApiOpenApi } from './api-contract.js';
import { z } from 'zod';

type Document = typeof tenantApiOpenApi;
type EmptyObject = Record<never, never>;
type ComponentSchemas = Document['components']['schemas'];
type Paths = Document['paths'];
type UnionToIntersection<Value> = (Value extends unknown ? (value: Value) => void : never) extends (value: infer Result) => void ? Result : never;
type SchemaTypeNames = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';
type ObjectSchemaType<Schema, Seen> = Schema extends { type: 'object'; properties: infer Props extends Record<string, unknown> }
  ? (Schema extends { required: readonly (infer Required extends keyof Props)[] } ? { [Key in Required]-?: JsonSchemaType<Props[Key], Seen> } : EmptyObject)
    & { [Key in Exclude<keyof Props, Schema extends { required: readonly (infer Required extends keyof Props)[] } ? Required : never>]?: JsonSchemaType<Props[Key], Seen> }
  : unknown;
type ConditionalKeys<Rule> = Rule extends { if: { properties: infer Condition extends Record<string, unknown> } }
  ? { [Key in keyof Condition]: Condition[Key] extends { const: unknown } ? Key : never }[keyof Condition]
  : never;
type ApplyPresenceRule<Base, Props, Rule> = Rule extends { if: { required: readonly [infer When extends keyof Props] }; then: { not: { required: readonly (infer Forbidden)[] } } }
  ? (Omit<Base, When | Extract<Forbidden, keyof Props>> & Record<When, Props[When]>)
    | (Omit<Base, When> & { [Key in When]?: never })
  : Base;
type ApplyConditionalRule<Base, Props, Rule> = Rule extends { if: unknown; then: infer Then }
  ? Rule extends { if: { properties: infer Condition extends Record<string, unknown> } }
    ? Extract<ConditionalKeys<Rule>, keyof Props> extends infer Discriminator
      ? [Discriminator] extends [never] ? Base
        : Discriminator extends keyof Props & keyof Condition
          ? Condition[Discriminator] extends { const: infer Literal }
            ? (Omit<Base, Discriminator | (Then extends { not: { required: readonly (infer Forbidden)[] } } ? Extract<Forbidden, keyof Props> : never)>
              & Record<Discriminator, Literal>
              & (Then extends { required: readonly (infer Required)[] } ? Pick<Props, Extract<Required, keyof Props>> : EmptyObject))
              | (Omit<Base, Discriminator> & Record<Discriminator, Exclude<Props[Discriminator], Literal>>)
            : Base
          : Base
      : Base
    : ApplyPresenceRule<Base, Props, Rule>
  : Base;
type JsonSchemaType<Schema, Seen = never> =
  Schema extends { $ref: `#/components/schemas/${infer Name}` }
    ? Name extends keyof ComponentSchemas ? Name extends Seen ? unknown : JsonSchemaType<ComponentSchemas[Name], Seen | Name> : unknown
    : Schema extends { const: infer Value } ? Value
    : Schema extends { enum: readonly (infer Value)[] } ? Value
    : Schema extends { oneOf: readonly (infer Item)[] } ? JsonSchemaType<Item, Seen>
    : Schema extends { anyOf: readonly (infer Item)[] } ? JsonSchemaType<Item, Seen>
    : Schema extends { allOf: readonly (infer Item)[]; properties: infer Props extends Record<string, unknown> }
      ? ApplyConditionalRule<JsonSchemaType<Omit<Schema, 'allOf'>, Seen>, Props, Item>
      : Schema extends { allOf: readonly (infer Item)[] } ? JsonSchemaType<Omit<Schema, 'allOf'>, Seen> & UnionToIntersection<JsonSchemaType<Item, Seen>>
    : Schema extends { type: readonly SchemaTypeNames[] } ? JsonSchemaType<{ [K in keyof Schema]: K extends 'type' ? Exclude<Schema['type'][number], 'null'> : Schema[K] }, Seen> | (Extract<Schema['type'][number], 'null'> extends never ? never : null)
    : Schema extends { type: 'string' } ? string
    : Schema extends { type: 'integer' | 'number' } ? number
    : Schema extends { type: 'boolean' } ? boolean
    : Schema extends { type: 'null' } ? null
    : Schema extends { type: 'array'; items: infer Item } ? JsonSchemaType<Item, Seen>[]
    : Schema extends { type: 'object'; properties: Record<string, unknown> } ? ObjectSchemaType<Schema, Seen>
      : unknown;

type OperationUnion = {
  [Path in keyof Paths]: {
    [Method in keyof Paths[Path]]: Paths[Path][Method] extends { operationId: string }
      ? Paths[Path][Method] & { readonly __path: Path; readonly __method: Method }
      : never
  }[keyof Paths[Path]]
}[keyof Paths];
type OperationMap = { [Operation in OperationUnion as Operation['operationId']]: Operation };
export type TenantApiOperationId = keyof OperationMap & string;
type OperationFor<Id extends TenantApiOperationId> = OperationMap[Id];
type ParametersOf<Operation> = Operation extends { parameters: readonly (infer Parameter)[] } ? Parameter : never;
type ParametersAt<Operation, Place extends string> = Extract<ParametersOf<Operation>, { in: Place }>;
type RequiredParameters<Parameters> = Parameters extends { required: true; name: infer Name extends string; schema: infer Schema }
  ? { [Key in Name]: JsonSchemaType<Schema> } : EmptyObject;
type OptionalParameters<Parameters> = Parameters extends { name: infer Name extends string; schema: infer Schema }
  ? Parameters extends { required: true } ? EmptyObject : { [Key in Name]?: JsonSchemaType<Schema> } : EmptyObject;
type ParameterObject<Operation, Place extends string> = [ParametersAt<Operation, Place>] extends [never]
  ? EmptyObject : UnionToIntersection<RequiredParameters<ParametersAt<Operation, Place>> & OptionalParameters<ParametersAt<Operation, Place>>>;
type RequiredParameterObject<Operation, Place extends string> = [ParametersAt<Operation, Place>] extends [never]
  ? EmptyObject : UnionToIntersection<RequiredParameters<ParametersAt<Operation, Place>>>;
type ParameterArgument<Operation, Place extends string, Name extends string> =
  keyof RequiredParameterObject<Operation, Place> extends never
    ? { readonly [Key in Name]?: ParameterObject<Operation, Place> }
    : { readonly [Key in Name]: ParameterObject<Operation, Place> };
type BodySchema<Operation> = Operation extends { requestBody: { content: { 'application/json': { schema: infer Schema } } } } ? Schema : never;
type BodyArgument<Operation> = [BodySchema<Operation>] extends [never] ? EmptyObject : Operation extends { requestBody: { required: true } }
  ? { body: JsonSchemaType<BodySchema<Operation>> } : { body?: JsonSchemaType<BodySchema<Operation>> };
export type TenantApiRequest<Id extends TenantApiOperationId = TenantApiOperationId> = Id extends TenantApiOperationId
  ? { readonly operationId: Id }
    & ParameterArgument<OperationFor<Id>, 'path', 'path'>
    & ParameterArgument<OperationFor<Id>, 'query', 'query'>
    & ParameterArgument<OperationFor<Id>, 'header', 'headers'>
    & BodyArgument<OperationFor<Id>>
  : never;
export type TenantApiInvocationFor<Id extends TenantApiOperationId, Actor = unknown> = TenantApiRequest<Id> & {
  readonly actor: Actor;
  readonly requestId: string;
};
type ResponseContent<Responses> = Responses extends { content: { 'application/json': { schema: infer Schema } } } ? JsonSchemaType<Schema> : never;
type SuccessResponse<Operation> = Operation extends { responses: infer Responses }
  ? { [Status in keyof Responses]: Status extends `2${string}` ? ResponseContent<Responses[Status]> : never }[keyof Responses]
  : never;
export type TenantApiOutput<Id extends TenantApiOperationId> = SuccessResponse<OperationFor<Id>>;

export interface TenantApiOperation {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly parameters?: readonly { readonly name: string; readonly in: string; readonly required?: boolean; readonly schema?: Record<string, unknown> }[];
  readonly requestBody?: { readonly required?: boolean; readonly content?: Record<string, { readonly schema?: Record<string, unknown> }> };
  readonly responses: Record<string, { readonly content?: Record<string, { readonly schema?: Record<string, unknown> }> }>;
}

const pathTable = tenantApiOpenApi.paths as unknown as Record<string, Record<string, Omit<TenantApiOperation, 'method' | 'path'>>>;
export const tenantApiOperations: readonly TenantApiOperation[] = Object.freeze(Object.entries(pathTable).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => Object.freeze({ ...operation, path, method: method.toUpperCase() })),
));
export const tenantApiOperationById: ReadonlyMap<string, TenantApiOperation> = new Map(tenantApiOperations.map(operation => [operation.operationId, operation]));

export interface TenantApiInvocation<Actor = unknown> {
  readonly operationId: TenantApiOperationId;
  readonly actor: Actor;
  readonly requestId: string;
  readonly path: Readonly<Record<string, unknown>>;
  readonly query: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
}

export interface TenantApiResult {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export type TenantApiOperationHandler<Id extends TenantApiOperationId, Actor = unknown> =
  (invocation: TenantApiInvocationFor<Id, Actor>) => Promise<TenantApiResult>;
export type TenantApiHandlerMap<Actor = unknown> = {
  readonly [Id in TenantApiOperationId]: TenantApiOperationHandler<Id, Actor>;
};

export type TenantApiExecutor<Actor = unknown> = (invocation: TenantApiInvocation<Actor>) => Promise<TenantApiResult>;

export function tenantApiParameterSchema(operation: TenantApiOperation, location: string) {
  const parameters = (operation.parameters ?? []).filter(parameter => parameter.in === location);
  const shape: Record<string, z.ZodType> = {};
  for (const parameter of parameters) {
    if (!parameter.schema) throw new Error(`Missing schema for ${operation.operationId} parameter ${parameter.name}`);
    let schema = apiJsonSchema(parameter.schema);
    if (location === 'query' && (parameter.schema.type === 'integer' || parameter.schema.type === 'number')) {
      const numberSchema = schema;
      schema = z.preprocess(value => {
        if (typeof value !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return value;
        return Number(value);
      }, numberSchema);
    } else if (location === 'query' && parameter.schema.type === 'boolean') {
      const booleanSchema = schema;
      schema = z.preprocess(value => value === 'true' ? true : value === 'false' ? false : value, booleanSchema);
    }
    shape[parameter.name] = parameter.required || 'default' in parameter.schema ? schema : schema.optional();
  }
  return { schema: z.strictObject(shape), parameters };
}

export function tenantApiRequestBodySchema(operation: TenantApiOperation) {
  const schema = operation.requestBody?.content?.['application/json']?.schema;
  return schema ? apiJsonSchema(schema) : undefined;
}

export function tenantApiResponseSchema(operation: TenantApiOperation, status: number) {
  const schema = operation.responses[String(status)]?.content?.['application/json']?.schema;
  return schema ? apiJsonSchema(schema) : undefined;
}

export const tenantApiDocument = tenantApiOpenApi;
