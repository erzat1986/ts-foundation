import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { DatasourceSourceNode, RegistryCategory, RegistryNode, RegistryTreeEntry } from '../model/registry.js';
import type { OpaqueSecretRef, SecretOwner } from '../model/secret-intent.js';
import type { Clock, RegistryTransactionScope, RegistryUnitOfWork, RequestIdempotencyKey } from '../ports/index.js';
import { assertRegistryNodeDeletable, deriveRegistrySubtree, validateRegistryForest } from '../policies/registry-tree.js';
import { normalizePoolPolicy } from '../policies/pool-policy.js';

type CreateBase = { readonly parentId: string | null; readonly name: string; readonly orderKey: string; readonly expectedTreeVersion: number };
export type CreateModuleCommand = CreateBase & { readonly code: string | null; readonly serviceName: string | null; readonly description: string | null };
export type CreateResourceCommand = CreateBase & { readonly code?: string | null; readonly clientType: string | null; readonly resType: string | null; readonly pagePath: string | null; readonly icon: string | null; readonly glyph: string | null; readonly description: string | null };
export type CreateDatasourceGroupCommand = CreateBase & { readonly description: string | null };
export type CreateDatasourceSourceCommand = CreateBase & { readonly adapterType: string; readonly poolPolicy?: DatasourceSourceNode['poolPolicy']; readonly description: string | null };
export type UpdateRegistryCommand = { readonly id: string; readonly parentId?: string | null; readonly name?: string; readonly orderKey?: string; readonly code?: string | null; readonly serviceName?: string | null; readonly clientType?: string | null; readonly resType?: string | null; readonly pagePath?: string | null; readonly icon?: string | null; readonly glyph?: string | null; readonly adapterType?: string; readonly poolPolicy?: DatasourceSourceNode['poolPolicy']; readonly state?: 'ACTIVE' | 'INACTIVE'; readonly expectedNodeVersion: number; readonly expectedTreeVersion: number; readonly requestId?: string };
export type DeleteRegistryCommand = { readonly id: string; readonly expectedNodeVersion: number; readonly expectedTreeVersion: number; readonly requestId?: string };
export interface CreateRegistryRequestOptions {
  readonly requestId?: string;
  /**
   * The trusted adapter supplies SHA-256 of the versioned canonical create
   * command, including any secret intent that changes the operation. Core
   * binds that hash to the actor, category and create operation.
   */
  readonly idempotency?: { readonly key: string; readonly inputHash: string };
}

/** 固定的平台注册表应用入口；只管理平台目录，不提供业务资源鉴权。 */
export class PlatformRegistryService {
  constructor(private readonly uow: RegistryUnitOfWork, private readonly nextId: () => string, private readonly clock: Clock) {}

  createModule(actor: TenantContext, command: CreateModuleCommand, options?: CreateRegistryRequestOptions) { actor = snapshotActorContext(actor);
  return this.create(actor, 'MODULE', command, ['parentId', 'name', 'orderKey', 'expectedTreeVersion', 'code', 'serviceName', 'description'], id => ({ category: 'MODULE', id, ...base(command), code: nullable(command.code, 500), serviceName: nullable(command.serviceName, 500), description: nullable(command.description), state: 'ACTIVE', version: 1 }), options); }
  createResource(actor: TenantContext, command: CreateResourceCommand, options?: CreateRegistryRequestOptions) { actor = snapshotActorContext(actor);
  return this.create(actor, 'RESOURCE', command, ['parentId', 'name', 'orderKey', 'expectedTreeVersion', 'code', 'clientType', 'resType', 'pagePath', 'icon', 'glyph', 'description'], id => ({ category: 'RESOURCE', id, ...base(command), ...(command.code === undefined ? {} : { code: nullable(command.code, 500) }), clientType: nullable(command.clientType, 500), resType: nullable(command.resType, 500), pagePath: nullable(command.pagePath), icon: nullable(command.icon, 500), glyph: nullable(command.glyph, 500), description: nullable(command.description), state: 'ACTIVE', version: 1 }), options); }
  createDatasourceGroup(actor: TenantContext, command: CreateDatasourceGroupCommand) { actor = snapshotActorContext(actor);
  return this.create(actor, 'DATASOURCE', command, ['parentId', 'name', 'orderKey', 'expectedTreeVersion', 'description'], id => ({ category: 'DATASOURCE', nodeType: 'GROUP', id, ...base(command), description: nullable(command.description), state: 'ACTIVE', version: 1 })); }
  createDatasourceSource(actor: TenantContext, command: CreateDatasourceSourceCommand) { actor = snapshotActorContext(actor);
  return this.create(actor, 'DATASOURCE', command, ['parentId', 'name', 'orderKey', 'expectedTreeVersion', 'adapterType', 'poolPolicy', 'description'], id => ({ category: 'DATASOURCE', nodeType: 'SOURCE', id, ...base(command), adapterType: text(command.adapterType, 128), ...poolPolicyFields(command.poolPolicy), secretConfigured: false, description: nullable(command.description), state: 'ACTIVE', version: 1 })); }
  createDatasourceSourceWithSecretRef(actor: TenantContext, command: CreateDatasourceSourceCommand, secretRef: OpaqueSecretRef, options?: CreateRegistryRequestOptions) {
    actor = snapshotActorContext(actor);
    const reference = text(secretRef, 2048) as OpaqueSecretRef;
    const owner = (id: string): SecretOwner => ({ kind: 'DATASOURCE_SOURCE', id, slot: 'runtime' });
    return this.create<DatasourceSourceNode>(actor, 'DATASOURCE', command, ['parentId', 'name', 'orderKey', 'expectedTreeVersion', 'adapterType', 'poolPolicy', 'description'],
      id => ({ category: 'DATASOURCE', nodeType: 'SOURCE', id, ...base(command), adapterType: text(command.adapterType, 128),
        ...poolPolicyFields(command.poolPolicy), secretConfigured: false, description: nullable(command.description), state: 'ACTIVE', version: 1 }),
      options, async (tx, node) => {
        if (!tx.secretBindings) throw new TenantError('CONFLICT');
        const bindingOwner = owner(node.id);
        const ownerVersion = await tx.secretBindings.getOwnerVersion(bindingOwner);
        await tx.secretBindings.set(bindingOwner, reference, ownerVersion);
        const persisted = (await tx.registry.list('DATASOURCE')).find(candidate => candidate.id === node.id);
        if (!persisted || persisted.category !== 'DATASOURCE' || persisted.nodeType !== 'SOURCE' || !persisted.secretConfigured) throw new TenantError('INVALID_TREE');
        return persisted;
      });
  }

  updateModule(actor: TenantContext, command: UpdateRegistryCommand) { actor = snapshotActorContext(actor);
  return this.update(actor, 'MODULE', command); }
  updateResource(actor: TenantContext, command: UpdateRegistryCommand) { actor = snapshotActorContext(actor);
  return this.update(actor, 'RESOURCE', command); }
  updateDatasource(actor: TenantContext, command: UpdateRegistryCommand) { actor = snapshotActorContext(actor);
  return this.update(actor, 'DATASOURCE', command); }
  updateDatasourceWithSecretRef(actor: TenantContext, command: UpdateRegistryCommand, secretRef: OpaqueSecretRef) {
    actor = snapshotActorContext(actor);
    const reference = text(secretRef, 2048) as OpaqueSecretRef;
    return this.update(actor, 'DATASOURCE', command, async (tx, current) => {
      if (current.category !== 'DATASOURCE' || current.nodeType !== 'SOURCE' || !tx.secretBindings) throw new TenantError('INVALID_INPUT');
      const owner: SecretOwner = { kind: 'DATASOURCE_SOURCE', id: current.id, slot: 'runtime' };
      const ownerVersion = await tx.secretBindings.getOwnerVersion(owner);
      if (ownerVersion !== current.version) throw new TenantError('VERSION_CONFLICT');
      await tx.secretBindings.set(owner, reference, ownerVersion);
      const persisted = (await tx.registry.list('DATASOURCE')).find(node => node.id === current.id);
      if (!persisted || persisted.category !== 'DATASOURCE' || persisted.nodeType !== 'SOURCE' || !persisted.secretConfigured) throw new TenantError('INVALID_TREE');
      return persisted;
    });
  }
  deleteModule(actor: TenantContext, command: DeleteRegistryCommand) { actor = snapshotActorContext(actor);
  return this.remove(actor, 'MODULE', command); }
  deleteResource(actor: TenantContext, command: DeleteRegistryCommand) { actor = snapshotActorContext(actor);
  return this.remove(actor, 'RESOURCE', command); }
  deleteDatasource(actor: TenantContext, command: DeleteRegistryCommand) { actor = snapshotActorContext(actor);
  return this.remove(actor, 'DATASOURCE', command); }

  async getTreeVersion(actor: TenantContext, category: RegistryCategory): Promise<number> {
    const actorSnapshot = snapshotActor(actor); validateCategory(category);
    return this.uow.transaction(async tx => {
      await tx.management.checkPlatform(actorSnapshot, `${category.toLowerCase()}:manage`);
      await tx.registry.lock(category);
      return tx.registry.getTreeVersion(category);
    });
  }

  async list(actor: TenantContext, category: RegistryCategory, rootId: string, expectedTreeVersion?: number): Promise<{ readonly entries: readonly RegistryTreeEntry[]; readonly treeVersion: number }> {
    const actorSnapshot = snapshotActor(actor); validateCategory(category);
    return this.uow.transaction(async tx => {
      await tx.management.checkPlatform(actorSnapshot, `${category.toLowerCase()}:manage`);
      await tx.registry.lock(category);
      const treeVersion = await tx.registry.getTreeVersion(category);
      if (expectedTreeVersion !== undefined && expectedTreeVersion !== treeVersion) throw new TenantError('VERSION_CONFLICT');
      const entries = deriveRegistrySubtree(await tx.registry.list(category), category, rootId);
      return { entries, treeVersion };
    });
  }

  /** 平面管理页按不可变ID排序游标；树展示的orderKey/id顺序由list返回，两个接口的排序契约不同。 */
  async listPage(actor: TenantContext, category: RegistryCategory, limit = 20, cursor?: string): Promise<{ readonly items: readonly RegistryNode[]; readonly nextCursor: string | null }> {
    const actorSnapshot = snapshotActor(actor); validateCategory(category);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || cursor !== undefined &&
      (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 128 || cursor.trim() !== cursor)) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.management.checkPlatform(actorSnapshot, `${category.toLowerCase()}:manage`);
      await tx.registry.lock(category);
      // A capped full-list port cannot prove that a keyset page is complete.
      if (!tx.registry.listPage) throw new TenantError('CONFLICT');
      const rows = await tx.registry.listPage(category, limit + 1, cursor ?? null);
      const items = rows.slice(0, limit);
      return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null };
    });
  }

  /** 数据源平面页同样按不可变ID排序，避免orderKey修改导致跨页游标重复或漏项。 */
  async listDatasourceSourcesPage(actor: TenantContext, limit = 20, cursor?: string): Promise<{ readonly items: readonly DatasourceSourceNode[]; readonly nextCursor: string | null }> {
    const actorSnapshot = snapshotActor(actor);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || cursor !== undefined &&
      (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 128 || cursor.trim() !== cursor)) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.management.checkPlatform(actorSnapshot,'datasource:manage');
      await tx.registry.lock('DATASOURCE');
      if (!tx.registry.listDatasourceSourcePage) throw new TenantError('CONFLICT');
      const rows = await tx.registry.listDatasourceSourcePage(limit + 1,cursor ?? null);
      if (rows.some(node => node.category !== 'DATASOURCE' || node.nodeType !== 'SOURCE')) throw new TenantError('INVALID_TREE');
      const items = rows.slice(0,limit) as readonly DatasourceSourceNode[];
      return { items,nextCursor:rows.length > limit ? items[items.length - 1]!.id : null };
    });
  }

  private async create<T extends RegistryNode>(actor: TenantContext, category: RegistryCategory, command: CreateBase, allowed: readonly string[], build: (id: string) => T,
    options?: CreateRegistryRequestOptions, afterInsert?: (tx: RegistryTransactionScope, node: T) => Promise<T>): Promise<RegistryTreeEntry> {
    const actorSnapshot = snapshotActor(actor);
    validateCreateOptions(options);
    validateCommand(command, allowed);
    return this.uow.transaction(async tx => {
      await tx.management.checkPlatform(actorSnapshot, `${category.toLowerCase()}:manage`);
      const idempotency = options?.idempotency ? await claimRegistryIdempotency(tx,actorSnapshot,category,options.idempotency) : null;
      if (idempotency?.status === 'COMPLETE') return readRegistryEntryResult(idempotency.resultRef,category);
      await tx.registry.lock(category);
      const version = await tx.registry.getTreeVersion(category);
      if (version !== command.expectedTreeVersion) throw new TenantError('VERSION_CONFLICT');
      const nodes = [...await tx.registry.list(category)];
      if (command.parentId !== null && !nodes.some(node => node.id === command.parentId && node.category === category && node.state === 'ACTIVE')) throw new TenantError('INVALID_TREE');
      const id = this.nextId(); if (!isText(id)) throw new TenantError('INVALID_INPUT');
      const node = build(id); validateRegistryForest([...nodes, node]);
      const insertedVersion = await tx.registry.insert(node, version);
      const storedNode = afterInsert ? await afterInsert(tx, node) : node;
      validateRegistryForest([...nodes, storedNode]);
      const eventVersion = afterInsert ? await tx.registry.getTreeVersion(category) : insertedVersion;
      await this.record(tx, actorSnapshot, category, id, eventVersion, 'created',options?.requestId);
      const all = [...nodes, storedNode];
      const entry = deriveRegistrySubtree(all, category, id)[0]!;
      if (idempotency?.status === 'CLAIMED') await tx.idempotency!.completeIdempotency(idempotency.key,
        idempotency.inputHash,idempotency.ownerToken,JSON.stringify(entry));
      return entry;
    });
  }

  private async update(actor: TenantContext, category: RegistryCategory, command: UpdateRegistryCommand,
    afterOwnerChange?: (tx: RegistryTransactionScope, current: RegistryNode) => Promise<RegistryNode>): Promise<RegistryTreeEntry> {
    const actorSnapshot = snapshotActor(actor);
    validateCommand(command, ['id', 'parentId', 'name', 'orderKey', 'code', 'serviceName', 'clientType', 'resType', 'pagePath', 'icon', 'glyph', 'adapterType', 'poolPolicy', 'state', 'expectedNodeVersion', 'expectedTreeVersion', 'requestId']);
    if (!isText(command.id) || !positive(command.expectedNodeVersion) || !positive(command.expectedTreeVersion)
      || command.requestId !== undefined && (!isText(command.requestId) || command.requestId.length > 200)
      || command.parentId === undefined && command.name === undefined && command.orderKey === undefined && command.code === undefined && command.serviceName === undefined && command.clientType === undefined && command.resType === undefined && command.pagePath === undefined && command.icon === undefined && command.glyph === undefined && command.adapterType === undefined && command.poolPolicy === undefined && command.state === undefined && afterOwnerChange === undefined
      || command.state !== undefined && command.state !== 'ACTIVE' && command.state !== 'INACTIVE') throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.management.checkPlatform(actorSnapshot, `${category.toLowerCase()}:manage`); await tx.registry.lock(category);
      const version = await tx.registry.getTreeVersion(category); if (version !== command.expectedTreeVersion) throw new TenantError('VERSION_CONFLICT');
      const nodes = [...await tx.registry.list(category)]; const current = nodes.find(node => node.category === category && node.id === command.id);
      if (!current || current.state === 'DELETED') throw new TenantError('NOT_FOUND');
      if (current.version !== command.expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
      if (command.state !== undefined && command.state !== 'ACTIVE' && await tx.registry.getReferenceCount(category, current.id) > 0) throw new TenantError('INVALID_TREE');
      if ((command.serviceName !== undefined && category !== 'MODULE' || command.code !== undefined && category !== 'MODULE' && category !== 'RESOURCE')
        || (command.clientType !== undefined || command.resType !== undefined || command.pagePath !== undefined || command.icon !== undefined || command.glyph !== undefined) && category !== 'RESOURCE') throw new TenantError('INVALID_INPUT');
      if ((command.adapterType !== undefined || command.poolPolicy !== undefined) && (category !== 'DATASOURCE' || current.category !== 'DATASOURCE' || current.nodeType !== 'SOURCE')) throw new TenantError('INVALID_INPUT');
      const updateBase = afterOwnerChange ? await afterOwnerChange(tx, current) : current;
      const next = { ...updateBase, ...(command.parentId === undefined ? {} : { parentId: command.parentId }), ...(command.name === undefined ? {} : { name: text(command.name, 200) }), ...(command.orderKey === undefined ? {} : { orderKey: text(command.orderKey, 128) }),
        ...(category === 'MODULE' && current.category === 'MODULE' ? { ...(command.code === undefined ? {} : { code: nullable(command.code,500) }), ...(command.serviceName === undefined ? {} : { serviceName: nullable(command.serviceName,500) }) } : {}),
        ...(category === 'RESOURCE' && current.category === 'RESOURCE' ? { ...(command.code === undefined ? {} : { code: nullable(command.code,500) }), ...(command.clientType === undefined ? {} : { clientType: nullable(command.clientType,500) }), ...(command.resType === undefined ? {} : { resType: nullable(command.resType,500) }), ...(command.pagePath === undefined ? {} : { pagePath: nullable(command.pagePath) }), ...(command.icon === undefined ? {} : { icon: nullable(command.icon,500) }), ...(command.glyph === undefined ? {} : { glyph: nullable(command.glyph,500) }) } : {}),
        ...(category === 'DATASOURCE' && updateBase.category === 'DATASOURCE' && updateBase.nodeType === 'SOURCE' ? { ...(command.adapterType === undefined ? {} : { adapterType: text(command.adapterType, 128) }), ...poolPolicyFields(command.poolPolicy) } : {}),
        ...(command.state === undefined ? {} : { state: command.state }), version: updateBase.version + (afterOwnerChange ? 0 : 1) } as RegistryNode;
      const replaced = nodes.map(node => node.id === current.id ? next : node); validateRegistryForest(replaced);
      const nextVersion = await tx.registry.updateVersioned(next, updateBase.version, version);
      await this.record(tx, actorSnapshot, category, current.id, nextVersion, 'updated',command.requestId);
      return deriveRegistrySubtree(replaced, category, current.id)[0]!;
    });
  }

  private async remove(actor: TenantContext, category: RegistryCategory, command: DeleteRegistryCommand): Promise<RegistryTreeEntry> {
    const actorSnapshot = snapshotActor(actor);
    validateCommand(command, ['id', 'expectedNodeVersion', 'expectedTreeVersion', 'requestId']);
    if (!isText(command.id) || !positive(command.expectedNodeVersion) || !positive(command.expectedTreeVersion)
      || command.requestId !== undefined && (!isText(command.requestId) || command.requestId.length > 200)) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.management.checkPlatform(actorSnapshot, `${category.toLowerCase()}:manage`);
      await tx.registry.lock(category);
      const version = await tx.registry.getTreeVersion(category); if (version !== command.expectedTreeVersion) throw new TenantError('VERSION_CONFLICT');
      const nodes = [...await tx.registry.list(category)]; const current = nodes.find(node => node.category === category && node.id === command.id);
      if (!current || current.state === 'DELETED') throw new TenantError('NOT_FOUND');
      if (current.version !== command.expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
      assertRegistryNodeDeletable(nodes, category, current.id, await tx.registry.getReferenceCount(category, current.id));
      const currentEntry = deriveRegistrySubtree(nodes,category,current.id)[0]!;
      const next = { ...current, state: 'DELETED' as const, version: current.version + 1 } as RegistryNode;
      const nextVersion = await tx.registry.updateVersioned(next, current.version, version);
      await this.record(tx, actorSnapshot, category, current.id, nextVersion, 'deleted',command.requestId);
      return { ...currentEntry,node:next };
    });
  }

  private async record(tx: Parameters<Parameters<RegistryUnitOfWork['transaction']>[0]>[0], actor: TenantContext, category: RegistryCategory, id: string, version: number, event: string, requestId?: string): Promise<void> {
    const eventId = this.nextId(); const occurredAt = this.clock.now(); const aggregateId = `registry:${category.toLowerCase()}`;
    await tx.appendAudit({ eventId, aggregateId, aggregateVersion: version, actorId: actor.subjectId, action: `registry.${category.toLowerCase()}.${event}`, requestId: requestId ?? eventId, occurredAt });
    await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: version, type: `registry.${category.toLowerCase()}.${event}`, payload: { category, id }, occurredAt });
  }
}

function base(command: CreateBase) { return { parentId: command.parentId, name: text(command.name, 200), orderKey: text(command.orderKey, 128) }; }
function poolPolicyFields(value: unknown): Pick<DatasourceSourceNode, 'poolPolicy'> | Record<never, never> {
  return value === undefined ? {} : { poolPolicy: normalizePoolPolicy(value) };
}
function validateCommand(value: unknown, allowed: readonly string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TenantError('INVALID_INPUT');
  try { const keys = Reflect.ownKeys(value); if (keys.some(key => typeof key !== 'string' || !allowed.includes(key)) || keys.some(key => { const d = Object.getOwnPropertyDescriptor(value, key); return !d || !d.enumerable || !('value' in d); })) throw new Error(); } catch { throw new TenantError('INVALID_INPUT'); }
}
function validateActor(actor: TenantContext): void { if (!actor || !isText(actor.subjectId)) throw new TenantError('INVALID_INPUT'); }
function snapshotActor(actor: TenantContext): TenantContext {
  validateActor(actor);
  return Object.freeze({ subjectId: actor.subjectId, sessionRef: actor.sessionRef,
    identityVersion: actor.identityVersion, verifiedAt: actor.verifiedAt,
    selectedTenantId: actor.selectedTenantId });
}
function validateCategory(category: unknown): asserts category is RegistryCategory { if (category !== 'MODULE' && category !== 'RESOURCE' && category !== 'DATASOURCE') throw new TenantError('INVALID_INPUT'); }
function nullable(value: unknown, maxLength = 2_000): string | null { if (value === null) return null; return text(value, maxLength); }
function text(value: unknown, maxLength = 2_000): string { if (!isText(value) || value.trim().length > maxLength) throw new TenantError('INVALID_INPUT'); return value.trim(); }
function isText(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }

type RegistryIdempotencyClaim =
  | { readonly status: 'CLAIMED'; readonly key: RequestIdempotencyKey; readonly inputHash: string; readonly ownerToken: string }
  | { readonly status: 'COMPLETE'; readonly resultRef: string };

async function claimRegistryIdempotency(tx: Parameters<Parameters<RegistryUnitOfWork['transaction']>[0]>[0], actor: TenantContext,
  category: RegistryCategory, input: NonNullable<CreateRegistryRequestOptions['idempotency']>): Promise<RegistryIdempotencyClaim> {
  if (!tx.idempotency) throw new TenantError('CONFLICT');
  const key = { subjectId: actor.subjectId,scope: `registry:${category}`,operation: 'create',key: input.key };
  const claim = await tx.idempotency.claimIdempotency(key,input.inputHash);
  if (claim.status === 'IN_PROGRESS') throw new TenantError('CONFLICT');
  return claim.status === 'COMPLETE' ? claim : { status:'CLAIMED',key,inputHash:input.inputHash,ownerToken:claim.ownerToken };
}

function validateCreateOptions(options: CreateRegistryRequestOptions | undefined): void {
  if (!options) return;
  if (options.requestId !== undefined && (!isText(options.requestId) || options.requestId.length > 200)) throw new TenantError('INVALID_INPUT');
  if (options.idempotency && (!isText(options.idempotency.key) || options.idempotency.key.length > 200
    || !/^[a-f0-9]{64}$/.test(options.idempotency.inputHash))) throw new TenantError('INVALID_INPUT');
}

function readRegistryEntryResult(value: string, category: RegistryCategory): RegistryTreeEntry {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const entry = parsed as Partial<RegistryTreeEntry>;
    const node = entry.node as Partial<RegistryNode> | undefined;
    if (!node || node.category !== category || !isText(node.id) || !positive(node.version)
      || !Array.isArray(entry.path) || !entry.path.every(isText) || entry.path.at(-1) !== node.id
      || !Number.isSafeInteger(entry.depth) || entry.depth !== entry.path.length - 1 || typeof entry.isLeaf !== 'boolean') throw new Error();
    return Object.freeze({ ...entry,node:Object.freeze(node as RegistryNode),path:Object.freeze([...entry.path]),depth:entry.depth!,isLeaf:entry.isLeaf });
  } catch { throw new TenantError('CONFLICT'); }
}
