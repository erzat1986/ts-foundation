import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { DatasourceBinding } from '../model/datasource-binding.js';
import type { DatasourceSourceNode, RegistryNode } from '../model/registry.js';
import type { Clock, DatasourceBindingUnitOfWork, RequestIdempotencyKey } from '../ports/index.js';
import type { DatasourceBindingPagePosition } from '../ports/datasource-binding.js';
import { resolveDatasourceBinding } from '../policies/datasource-binding.js';
import { normalizePoolPolicy } from '../policies/pool-policy.js';
import { validateRegistryForest } from '../policies/registry-tree.js';

export interface CreateDatasourceBindingCommand {
  readonly tenantId: string; readonly moduleId: string; readonly alias: string; readonly sourceId: string | null;
  readonly fallbackOrder: DatasourceBinding['fallbackOrder']; readonly isDefault: boolean; readonly buildState: number | null;
  readonly poolPolicyOverride?: DatasourceBinding['poolPolicyOverride'];
}
export interface UpdateDatasourceBindingCommand extends CreateDatasourceBindingCommand {
  readonly bindingId: string; readonly expectedVersion: number; readonly requestId?: string;
}
export interface DisableDatasourceBindingCommand { readonly tenantId: string; readonly bindingId: string; readonly expectedVersion: number; readonly requestId?: string; }
export interface PreviewDatasourceBindingQuery { readonly tenantId: string; readonly moduleId: string; readonly alias: string; }
export interface DatasourceBindingRequestOptions {
  readonly requestId?: string;
  readonly idempotency?: { readonly key: string; readonly inputHash: string };
}

const createFields = ['tenantId', 'moduleId', 'alias', 'sourceId', 'fallbackOrder', 'isDefault', 'buildState', 'poolPolicyOverride'] as const;

/** 固定租户路由管理服务；只处理控制面元数据，不创建连接池或访问数据面。 */
export class DatasourceBindingService {
  constructor(private readonly uow: DatasourceBindingUnitOfWork, private readonly nextId: () => string, private readonly clock: Clock) {}

  async create(actor: TenantContext, command: CreateDatasourceBindingCommand, options?: DatasourceBindingRequestOptions): Promise<DatasourceBinding> {
    actor = snapshotActorContext(actor);
    const input = validateCreate(actor, command, createFields);
    validateRequestOptions(options);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, input.tenantId, 'module-route:manage');
      const idempotency = options?.idempotency
        ? await claimBindingIdempotency(tx, actor, input.tenantId, 'create', options.idempotency) : null;
      if (idempotency?.status === 'COMPLETE') return readBindingResult(idempotency.resultRef);
      await lockAndValidateTargets(tx, input.moduleId, input.sourceId);
      if (await tx.bindings.getExact(input.tenantId, input.moduleId, input.alias)) throw new TenantError('INVALID_TREE');
      const binding: DatasourceBinding = { id: requireId(this.nextId()), ...input, state: 'ACTIVE', version: 1 };
      await tx.bindings.insert(binding);
      await emit(tx, this.nextId, this.clock, actor, binding, 'module-route.binding.created', options?.requestId);
      if (idempotency?.status === 'CLAIMED') await tx.idempotency!.completeIdempotency(idempotency.key,
        idempotency.inputHash,idempotency.ownerToken,JSON.stringify(binding));
      return binding;
    });
  }

  async update(actor: TenantContext, command: UpdateDatasourceBindingCommand): Promise<DatasourceBinding> {
    actor = snapshotActorContext(actor);
    const input = validateUpdate(actor, command);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, input.tenantId, 'module-route:manage');
      await lockAndValidateTargets(tx, input.values.moduleId, input.values.sourceId);
      const current = await tx.bindings.getByTenantAndId(input.tenantId, input.bindingId);
      if (!current || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== input.expectedVersion) throw new TenantError('VERSION_CONFLICT');
      const duplicate = await tx.bindings.getExact(input.tenantId, input.values.moduleId, input.values.alias);
      if (duplicate && duplicate.id !== current.id) throw new TenantError('INVALID_TREE');
      const binding: DatasourceBinding = { id: current.id, ...input.values, state: 'ACTIVE', version: current.version + 1 };
      await tx.bindings.updateVersioned(binding, current.version);
      await emit(tx, this.nextId, this.clock, actor, binding, 'module-route.binding.updated', input.requestId);
      return binding;
    });
  }

  async disable(actor: TenantContext, command: DisableDatasourceBindingCommand): Promise<DatasourceBinding> {
    actor = snapshotActorContext(actor);
    validateActor(actor); assertExactKeys(command, ['tenantId', 'bindingId', 'expectedVersion', 'requestId']);
    validateId(command.tenantId); validateId(command.bindingId); validateVersion(command.expectedVersion);
    validateRequestId(command.requestId);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, command.tenantId, 'module-route:manage');
      await tx.registry.lock('MODULE'); await tx.registry.lock('DATASOURCE');
      const binding = projectBinding(await tx.bindings.disableVersioned(command.tenantId, command.bindingId, command.expectedVersion));
      await emit(tx, this.nextId, this.clock, actor, binding, 'module-route.binding.disabled', command.requestId);
      return binding;
    });
  }

  async getForManagement(actor: TenantContext, tenantId: string, bindingId: string): Promise<DatasourceBinding> {
    actor = snapshotActorContext(actor);
    validateActor(actor); validateId(tenantId); validateId(bindingId);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor,tenantId,'module-route:manage');
      const binding = await tx.bindings.getByTenantAndId(tenantId,bindingId);
      if (!binding || binding.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      return projectBinding(binding);
    });
  }

  async list(actor: TenantContext, tenantId: string): Promise<readonly DatasourceBinding[]> {
    actor = snapshotActorContext(actor);
    validateActor(actor); validateId(tenantId);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, tenantId, 'module-route:read');
      return [...await tx.bindings.listByTenant(tenantId)].map(projectBinding).filter(binding => binding.state !== 'DELETED')
        .sort((a, b) => compareText(a.moduleId, b.moduleId) || compareText(a.alias, b.alias) || compareText(a.id, b.id));
    });
  }

  async listPage(actor: TenantContext, tenantId: string, limit = 20, cursor?: string): Promise<{
    readonly items: readonly DatasourceBinding[]; readonly nextCursor: string | null;
  }> {
    actor = snapshotActorContext(actor);
    validateActor(actor); validateId(tenantId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TenantError('INVALID_INPUT');
    const after = cursor === undefined ? null : decodeBindingPageCursor(cursor, tenantId);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, tenantId, 'module-route:read');
      if (!tx.bindings.listByTenantPage) throw new TenantError('CONFLICT');
      const rows = await tx.bindings.listByTenantPage(tenantId, limit + 1, after);
      const items = rows.slice(0, limit).map(projectBinding);
      const last = items.at(-1);
      return Object.freeze({
        items: Object.freeze(items),
        nextCursor: rows.length > limit && last ? encodeBindingPageCursor(tenantId, last) : null,
      });
    });
  }

  async preview(actor: TenantContext, query: PreviewDatasourceBindingQuery) {
    actor = snapshotActorContext(actor);
    validateActor(actor); validateId(query?.tenantId); validateId(query?.moduleId); validateId(query?.alias);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, query.tenantId, 'module-route:read');
      const { modules, datasources } = await lockAndReadRegistryTargets(tx);
      const binding = await tx.bindings.getExact(query.tenantId, query.moduleId, query.alias);
      if (!binding || binding.state !== 'ACTIVE') throw new TenantError('ROUTE_NOT_CONFIGURED');
      if (!modules.some(node => node.id === query.moduleId && node.state === 'ACTIVE')) throw new TenantError('INVALID_TREE');
      const candidates = binding.sourceId === null
        ? await tx.bindings.listFallbackCandidates(query.tenantId, query.moduleId, query.alias) : [];
      const sources = datasources.filter(isDatasourceSource);
      return resolveDatasourceBinding({ binding, candidates, sources });
    });
  }
}

type DatasourceRegistrySnapshot = {
  readonly modules: readonly RegistryNode[];
  readonly datasources: readonly RegistryNode[];
};

async function lockAndReadRegistryTargets(tx: Parameters<Parameters<DatasourceBindingUnitOfWork['transaction']>[0]>[0]): Promise<DatasourceRegistrySnapshot> {
  // 与平台注册树的引用检查共享MODULE→DATASOURCE锁序，阻止绑定与停用/删除交错。
  await tx.registry.lock('MODULE'); await tx.registry.lock('DATASOURCE');
  const modules = await tx.registry.list('MODULE'); const datasources = await tx.registry.list('DATASOURCE');
  validateRegistryForest([...modules, ...datasources]);
  return { modules, datasources };
}

async function lockAndValidateTargets(tx: Parameters<Parameters<DatasourceBindingUnitOfWork['transaction']>[0]>[0], moduleId: string, sourceId: string | null): Promise<void> {
  const { modules, datasources } = await lockAndReadRegistryTargets(tx);
  if (!modules.some(node => node.id === moduleId && node.state === 'ACTIVE')) throw new TenantError('INVALID_TREE');
  if (sourceId !== null && !datasources.some(node => isDatasourceSource(node) && node.id === sourceId && node.state === 'ACTIVE')) throw new TenantError('INVALID_TREE');
}

function validateCreate(actor: TenantContext, command: CreateDatasourceBindingCommand, allowed: readonly string[]): Omit<DatasourceBinding, 'id' | 'state' | 'version'> {
  validateActor(actor); assertExactKeys(command, allowed);
  validateId(command.tenantId); validateId(command.moduleId); validateId(command.alias);
  if (command.sourceId !== null) validateId(command.sourceId);
  if (command.fallbackOrder !== 'TENANT_FIRST' && command.fallbackOrder !== 'MODULE_FIRST' || typeof command.isDefault !== 'boolean' ||
      !validBuildState(command.buildState)) throw new TenantError('INVALID_INPUT');
  const poolPolicyOverride = command.poolPolicyOverride === undefined ? undefined : normalizePoolPolicy(command.poolPolicyOverride);
  return { tenantId: command.tenantId, moduleId: command.moduleId, alias: command.alias, sourceId: command.sourceId,
    fallbackOrder: command.fallbackOrder, isDefault: command.isDefault, buildState: command.buildState,
    ...(poolPolicyOverride === undefined ? {} : { poolPolicyOverride }) };
}

function validateUpdate(actor: TenantContext, command: UpdateDatasourceBindingCommand): { readonly tenantId: string; readonly bindingId: string; readonly expectedVersion: number; readonly values: Omit<DatasourceBinding, 'id' | 'state' | 'version'>; readonly requestId?: string } {
  assertExactKeys(command, [...createFields, 'bindingId', 'expectedVersion', 'requestId']);
  validateId(command.bindingId); validateVersion(command.expectedVersion);
  validateRequestId(command.requestId);
  const values = validateCreate(actor, command, [...createFields, 'bindingId', 'expectedVersion', 'requestId']);
  return { tenantId: command.tenantId, bindingId: command.bindingId, expectedVersion: command.expectedVersion, values,
    ...(command.requestId === undefined ? {} : { requestId: command.requestId }) };
}

/** Repository边界只投影公开模型字段，避免额外列进入普通管理响应。 */
function projectBinding(value: unknown): DatasourceBinding {
  const id = readField(value, 'id'); const tenantId = readField(value, 'tenantId'); const moduleId = readField(value, 'moduleId');
  const alias = readField(value, 'alias'); const sourceId = readField(value, 'sourceId'); const fallbackOrder = readField(value, 'fallbackOrder');
  const isDefault = readField(value, 'isDefault'); const buildState = readField(value, 'buildState'); const state = readField(value, 'state'); const version = readField(value, 'version');
  const matchedRule = readOptionalField(value, 'matchedRule');
  if (!validText(id, 128) || !validText(tenantId, 128) || !validText(moduleId, 128) || !validText(alias, 128) ||
      sourceId !== null && !validText(sourceId, 128) || fallbackOrder !== 'TENANT_FIRST' && fallbackOrder !== 'MODULE_FIRST' ||
      typeof isDefault !== 'boolean' || !validBuildState(buildState) ||
      state !== 'ACTIVE' && state !== 'INACTIVE' && state !== 'DELETED' || !Number.isSafeInteger(version) || Number(version) < 1) {
    throw new TenantError('INVALID_TREE');
  }
  if (matchedRule !== undefined && matchedRule !== 'EXACT' && matchedRule !== 'TENANT_DEFAULT' && matchedRule !== 'MODULE_DEFAULT') {
    throw new TenantError('INVALID_TREE');
  }
  const poolPolicyOverride = readOptionalField(value, 'poolPolicyOverride');
  return { id, tenantId, moduleId, alias, sourceId: sourceId as string | null,
    fallbackOrder, isDefault, buildState: buildState as number | null, state, version: version as number,
    ...(matchedRule === undefined ? {} : { matchedRule }),
    ...(poolPolicyOverride === undefined ? {} : { poolPolicyOverride: normalizePoolPolicy(poolPolicyOverride) }) };
}

async function emit(tx: Parameters<Parameters<DatasourceBindingUnitOfWork['transaction']>[0]>[0], nextId: () => string, clock: Clock,
  actor: TenantContext, binding: DatasourceBinding, event: string, requestId?: string): Promise<void> {
  const eventId = requireId(nextId()); const occurredAt = clock.now(); const aggregateId = `datasource-binding:${binding.id}`;
  await tx.appendAudit({ eventId, aggregateId, aggregateVersion: binding.version, actorId: actor.subjectId, action: event, requestId: requestId ?? eventId, occurredAt });
  await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: binding.version, type: event,
    payload: { tenantId: binding.tenantId, bindingId: binding.id, moduleId: binding.moduleId, alias: binding.alias }, occurredAt });
}

function validateActor(actor: TenantContext): void { if (!actor || !validText(actor.subjectId, 128)) throw new TenantError('INVALID_INPUT'); }
function validateId(value: unknown): asserts value is string { if (!validText(value, 128)) throw new TenantError('INVALID_INPUT'); }
function validateVersion(value: unknown): asserts value is number { if (!Number.isSafeInteger(value) || Number(value) < 1) throw new TenantError('INVALID_INPUT'); }
function validateRequestId(value: unknown): void { if (value !== undefined && !validText(value,200)) throw new TenantError('INVALID_INPUT'); }
function validateRequestOptions(options: DatasourceBindingRequestOptions | undefined): void {
  if (options === undefined) return;
  assertExactKeys(options,['requestId','idempotency']);
  validateRequestId(options.requestId);
  if (options.idempotency !== undefined) {
    assertExactKeys(options.idempotency,['key','inputHash']);
    if (!validText(options.idempotency.key,200) || !/^[a-f0-9]{64}$/.test(options.idempotency.inputHash)) throw new TenantError('INVALID_INPUT');
  }
}
function assertExactKeys(value: unknown, allowed: readonly string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TenantError('INVALID_INPUT');
  try {
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== 'string' || !allowed.includes(key)) || keys.some(key => { const descriptor = Object.getOwnPropertyDescriptor(value, key); return !descriptor || !descriptor.enumerable || !('value' in descriptor); })) throw new Error();
    for (const key of allowed) if (key === 'tenantId' || key === 'moduleId' || key === 'alias' || key === 'sourceId' || key === 'fallbackOrder' || key === 'isDefault' || key === 'buildState' || key === 'bindingId' || key === 'expectedVersion') if (!keys.includes(key)) throw new Error();
  } catch { throw new TenantError('INVALID_INPUT'); }
}
function readField(value: unknown, key: string): unknown {
  const result = readOptionalField(value, key);
  if (result === undefined) throw new TenantError('INVALID_TREE');
  return result;
}
function readOptionalField(value: unknown, key: string): unknown {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return undefined;
    if (!descriptor.enumerable || !('value' in descriptor)) throw new Error();
    return descriptor.value;
  } catch { throw new TenantError('INVALID_TREE'); }
}
function isDatasourceSource(node: { readonly category: string; readonly nodeType?: string }): node is DatasourceSourceNode { return node.category === 'DATASOURCE' && node.nodeType === 'SOURCE'; }
function validText(value: unknown, maxLength: number): value is string { return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim() === value; }
function validBuildState(value: unknown): value is number | null {
  return value === null || Number.isInteger(value) && Number(value) >= -2_147_483_648 && Number(value) <= 2_147_483_647;
}
function requireId(value: string): string { validateId(value); return value; }
function compareText(a: string, b: string): number {
  const left = Array.from(a, character => character.codePointAt(0)!);
  const right = Array.from(b, character => character.codePointAt(0)!);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

type BindingIdempotencyClaim =
  | { readonly status:'CLAIMED'; readonly key:RequestIdempotencyKey; readonly inputHash:string; readonly ownerToken:string }
  | { readonly status:'COMPLETE'; readonly resultRef:string };

async function claimBindingIdempotency(tx: Parameters<Parameters<DatasourceBindingUnitOfWork['transaction']>[0]>[0], actor:TenantContext,
  tenantId:string, operation:'create', input:NonNullable<DatasourceBindingRequestOptions['idempotency']>):Promise<BindingIdempotencyClaim> {
  if (!tx.idempotency) throw new TenantError('CONFLICT');
  const key = {subjectId:actor.subjectId,scope:`module-routes:${tenantId}`,operation,key:input.key};
  const claim = await tx.idempotency.claimIdempotency(key,input.inputHash);
  if (claim.status==='IN_PROGRESS') throw new TenantError('CONFLICT');
  return claim.status==='COMPLETE' ? claim : {status:'CLAIMED',key,inputHash:input.inputHash,ownerToken:claim.ownerToken};
}

function readBindingResult(value:string):DatasourceBinding {
  try { return projectBinding(JSON.parse(value) as unknown); }
  catch { throw new TenantError('CONFLICT'); }
}

function encodeBindingPageCursor(tenantId: string, position: DatasourceBindingPagePosition): string {
  return encodeURIComponent(JSON.stringify({ version: 2, tenantId, moduleId: position.moduleId, alias: position.alias, id: position.id }));
}

function decodeBindingPageCursor(cursor: string, tenantId: string): DatasourceBindingPagePosition {
  if (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 1_024) throw new TenantError('INVALID_INPUT');
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).length !== 5 || value.version !== 2 || value.tenantId !== tenantId) throw new Error();
    validateId(value.moduleId); validateId(value.alias); validateId(value.id);
    return { moduleId: value.moduleId as string, alias: value.alias as string, id: value.id as string };
  } catch { throw new TenantError('INVALID_INPUT'); }
}
