import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { ConfigGroupNode, ConfigNode, ConfigScope, ConfigValueNode, NewConfigValueNode } from '../model/config-node.js';
import type { ConfigValue } from '../model/config.js';
import type { ConfigSecretOwner, OpaqueSecretRef } from '../model/secret-intent.js';
import type { Clock, ConfigNodeAuthorization, ConfigNodeUnitOfWork, RequestIdempotencyKey } from '../ports/index.js';
import type { SecretBindingRepository } from '../ports/secret-intent.js';
import { isValidConfigValue, listConfigSubtree, MAX_CONFIG_SUBTREE_NODES, snapshotConfigValue, validateConfigTree } from '../policies/config-tree.js';

interface CreateNodeCommand { readonly scope: ConfigScope; readonly parentId: string | null; readonly name: string; readonly orderKey: string; readonly expectedScopeVersion: number; }
export type CreateConfigGroupCommand = CreateNodeCommand;
export interface CreateConfigValueCommand extends CreateNodeCommand {
  readonly namespace: string;
  readonly key: string;
  readonly setting: ConfigValue;
}
export interface UpdateConfigValueCommand {
  readonly scope: ConfigScope;
  readonly nodeId: string;
  readonly expectedNodeVersion: number;
  readonly expectedScopeVersion: number;
  readonly requestId?: string;
}
export interface SetConfigValueCommand extends UpdateConfigValueCommand { readonly setting: ConfigValue; }
export interface SetConfigSecretCommand extends UpdateConfigValueCommand { readonly secretRef: OpaqueSecretRef; }
export interface ConfigNodeRequestOptions {
  readonly requestId?: string;
  readonly idempotency?: { readonly key: string; readonly inputHash: string };
}
export interface ConfigNodePage { readonly items: readonly ConfigNode[]; readonly nextCursor: string | null; }
export interface UpdateConfigGroupCommand { readonly scope: ConfigScope; readonly groupId: string; readonly name?: string; readonly orderKey?: string; readonly expectedNodeVersion: number; readonly expectedScopeVersion: number; }
export interface DeleteConfigGroupCommand { readonly scope: ConfigScope; readonly groupId: string; readonly expectedNodeVersion: number; readonly expectedScopeVersion: number; readonly requestId?: string; }
export interface PatchConfigNodeCommand { readonly scope: ConfigScope; readonly nodeId: string; readonly expectedNodeVersion: number; readonly expectedScopeVersion: number; readonly requestId?: string; readonly change: { readonly parentId?: string | null; readonly name?: string; readonly orderKey?: string; readonly namespace?: string; readonly key?: string; readonly setting?: ConfigValue; readonly secretRef?: OpaqueSecretRef }; }

export class ConfigNodeService {
  private readonly maxSubtreeNodes: number;
  constructor(private readonly uow: ConfigNodeUnitOfWork, private readonly authorization: ConfigNodeAuthorization,
    private readonly nextId: () => string, private readonly clock: Clock, maxSubtreeNodes = MAX_CONFIG_SUBTREE_NODES) {
    if (!Number.isSafeInteger(maxSubtreeNodes) || maxSubtreeNodes < 1 || maxSubtreeNodes > MAX_CONFIG_SUBTREE_NODES) throw new TenantError('INVALID_INPUT');
    this.maxSubtreeNodes = maxSubtreeNodes;
  }

  async createGroup(actor: TenantContext, command: CreateConfigGroupCommand, options?: ConfigNodeRequestOptions): Promise<ConfigGroupNode> {
    actor = snapshotActorContext(actor);
    const common = validateCommand(actor, command);
    return this.create(actor, common, id => ({ id, scope: common.scope, parentId: common.parentId, name: common.name, orderKey: common.orderKey,
      type: 'GROUP', state: 'ACTIVE', version: 1 }), options);
  }

  async createValue(actor: TenantContext, command: CreateConfigValueCommand, options?: ConfigNodeRequestOptions): Promise<ConfigValueNode> {
    actor = snapshotActorContext(actor);
    const common = validateCommand(actor, command);
    if (!validName(command.namespace) || !validName(command.key)) throw new TenantError('INVALID_INPUT');
    const setting = snapshotConfigValue(command.setting);
    const candidate: NewConfigValueNode = { scope: common.scope, parentId: common.parentId, name: common.name, orderKey: common.orderKey,
      type: 'VALUE', state: 'ACTIVE', namespace: command.namespace, key: command.key, setting, version: 1 };
    return this.create(actor, common, id => ({ ...candidate, id }), options);
  }

  async createValueWithSecretRef(actor: TenantContext, command: Omit<CreateConfigValueCommand, 'setting'>, secretRef: OpaqueSecretRef, options?: ConfigNodeRequestOptions): Promise<ConfigValueNode> {
    actor = snapshotActorContext(actor);
    const common = validateCommand(actor, command);
    const namespace = command.namespace;
    const key = command.key;
    if (!validName(namespace) || !validName(key)) throw new TenantError('INVALID_INPUT');
    validateSecretRef(secretRef);
    const request = snapshotRequestOptions(options);
    const placeholder = { mode: 'SET', value: null } as const;
    return this.uow.transaction(async tx => {
      await tx.configNodes.lockScope(common.scope);
      await this.authorize(actor, common.scope, 'config:manage');
      const idempotency = request?.idempotency ? await claimConfigNodeIdempotency(tx, actor, common.scope, request.idempotency) : null;
      if (idempotency?.status === 'COMPLETE') return readConfigNodeResult(await tx.configNodes.list(common.scope), idempotency.resultRef, 'VALUE') as ConfigValueNode;
      const currentVersion = await tx.configNodes.getScopeVersion(common.scope);
      if (currentVersion !== common.expectedScopeVersion) throw new TenantError('VERSION_CONFLICT');
      const existing = await tx.configNodes.list(common.scope);
      if (common.parentId !== null) {
        const parent = existing.find(node => node.id === common.parentId);
        if (!parent || parent.type !== 'GROUP' || parent.state !== 'ACTIVE') throw new TenantError('INVALID_TREE');
      }
      const id = requireValidId(this.nextId());
      const node: ConfigValueNode = { id, scope: common.scope, parentId: common.parentId, name: common.name, orderKey: common.orderKey,
        type: 'VALUE', state: 'ACTIVE', namespace, key, setting: placeholder, version: 1 };
      validateConfigTree([...existing, node]);
      const insertedScopeVersion = await tx.configNodes.insert(node, currentVersion);
      const bindings = requireConfigSecretBindings(tx.secretBindings);
      const owner: ConfigSecretOwner = { kind: 'CONFIG_NODE', id, slot: 'value' };
      const ownerVersion = await bindings.getOwnerVersion(owner);
      const boundVersion = await bindings.set(owner, validateSecretRef(secretRef), ownerVersion);
      const finalScopeVersion = await tx.configNodes.getScopeVersion(common.scope);
      if (insertedScopeVersion !== currentVersion + 1 || boundVersion !== 2 || finalScopeVersion !== currentVersion + 2) throw new TenantError('VERSION_CONFLICT');
      const persisted: ConfigValueNode = { ...node, setting: placeholder, version: boundVersion, secretConfigured: true };
      const eventId = requireValidId(this.nextId()); const occurredAt = this.clock.now(); const aggregateId = scopeAggregateId(common.scope);
      await tx.appendAudit({ eventId, aggregateId, aggregateVersion: finalScopeVersion, actorId: actor.subjectId, action: 'config.value.secret.set', requestId: request?.requestId ?? eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: finalScopeVersion, type: 'config.value.secret.set', payload: { scope: aggregateId, nodeId: id }, occurredAt });
      if (idempotency?.status === 'CLAIMED') await tx.idempotency!.completeIdempotency(idempotency.key,idempotency.inputHash,idempotency.ownerToken,id);
      return persisted;
    });
  }

  async listConfigGroup(actor: TenantContext, input: { readonly scope: ConfigScope; readonly groupId: string }): Promise<readonly ConfigNode[]> {
    actor = snapshotActorContext(actor);
    if (!input || !actor || !validName(actor.subjectId)) throw new TenantError('INVALID_INPUT');
    const scope = validateScope(input.scope);
    const groupId = input.groupId;
    if (!validName(groupId)) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await this.authorize(actor, scope, 'config:read');
      const nodes = await tx.configNodes.listSubtree(scope, groupId, this.maxSubtreeNodes);
      const subtree = listConfigSubtree(nodes, groupId);
      if (subtree.length > this.maxSubtreeNodes) throw new TenantError('TREE_LIMIT_EXCEEDED');
      return subtree;
    });
  }

  async listPage(actor: TenantContext, scopeInput: ConfigScope, limit = 20, cursor?: string): Promise<ConfigNodePage> {
    actor = snapshotActorContext(actor);
    if (!actor || !validName(actor.subjectId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      cursor !== undefined && (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 1024 || cursor.trim() !== cursor)) throw new TenantError('INVALID_INPUT');
    const scope = validateScope(scopeInput);
    const afterId = cursor === undefined ? null : decodeConfigNodeCursor(cursor, scope);
    return this.uow.transaction(async tx => {
      await this.authorize(actor, scope, 'config:read');
      // A page request must never degrade into loading the entire configuration scope.
      if (!tx.configNodeQueries) throw new TenantError('CONFLICT');
      const rows = await tx.configNodeQueries.listPage(scope, limit + 1, afterId);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return Object.freeze({ items: Object.freeze(items), nextCursor: rows.length > limit && last ? encodeConfigNodeCursor(scope, last.id) : null });
    });
  }

  async patchNode(actor: TenantContext, command: PatchConfigNodeCommand): Promise<ConfigNode> {
    actor = snapshotActorContext(actor);
    const input = snapshotPatchConfigNodeCommand(command);
    const scope = validateMutation(actor, input.scope, input.nodeId, input.expectedNodeVersion, input.expectedScopeVersion);
    const change = input.change;
    if (!change || Object.keys(change).length === 0 || Object.keys(change).some(key => !['parentId','name','orderKey','namespace','key','setting','secretRef'].includes(key)) ||
      change.parentId !== undefined && change.parentId !== null && !validName(change.parentId) ||
      change.name !== undefined && (!validName(change.name) || change.name.length > 200) ||
      change.orderKey !== undefined && !validName(change.orderKey) ||
      change.namespace !== undefined && !validName(change.namespace) || change.key !== undefined && !validName(change.key) ||
      change.setting !== undefined && !isValidConfigValue(change.setting) || change.secretRef !== undefined && !validateSecretRef(change.secretRef)) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.configNodes.lockScope(scope);
      await this.authorize(actor, scope, 'config:manage');
      const scopeVersion = await tx.configNodes.getScopeVersion(scope);
      if (scopeVersion !== input.expectedScopeVersion) throw new TenantError('VERSION_CONFLICT');
      const nodes = await tx.configNodes.list(scope);
      const current = nodes.find(node => node.id === input.nodeId && node.state === 'ACTIVE');
      if (!current) throw new TenantError('NOT_FOUND');
      if (current.version !== input.expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
      if ((current.type === 'GROUP' && (change.namespace !== undefined || change.key !== undefined || change.setting !== undefined || change.secretRef !== undefined)) ||
          change.secretRef !== undefined && change.setting !== undefined ||
          (current.type === 'VALUE' && change.setting?.mode === 'SET' && change.setting.value === undefined)) throw new TenantError('INVALID_INPUT');
      const parentId = change.parentId === undefined ? current.parentId : change.parentId;
      if (parentId !== null) {
        const parent = nodes.find(node => node.id === parentId && node.state === 'ACTIVE');
        if (!parent || parent.type !== 'GROUP') throw new TenantError('INVALID_TREE');
      }
      const { secretRef, ...nodeChangeInput } = change;
      const candidate = { ...current, ...nodeChangeInput,
        ...(current.type === 'VALUE' && current.secretConfigured && change.setting !== undefined ? { secretConfigured: false as const } : {}),
        ...(secretRef !== undefined ? { setting: { mode: 'SET' as const, value: null }, secretConfigured: true as const } : {}),
        parentId, version: current.version + 1 } as ConfigNode;
      const nextNodes = nodes.map(node => node.id === current.id ? candidate : node);
      validateConfigTree(nextNodes);
      let expectedNodeVersion = current.version;
      let expectedScopeVersion = scopeVersion;
      if (current.type === 'VALUE' && current.secretConfigured && change.setting !== undefined) {
        const bindings = requireConfigSecretBindings(tx.secretBindings);
        const nextOwnerVersion = await bindings.delete({ kind: 'CONFIG_NODE', id: current.id, slot: 'value' }, expectedNodeVersion);
        if (nextOwnerVersion !== expectedNodeVersion + 1) throw new TenantError('VERSION_CONFLICT');
        expectedNodeVersion = nextOwnerVersion; expectedScopeVersion++;
      }
      const nodeChange = { ...nodeChangeInput, ...(secretRef !== undefined ? { setting: { mode: 'SET' as const, value: null } } : {}) };
      if (current.type === 'VALUE' && change.secretRef !== undefined) {
        const bindings = requireConfigSecretBindings(tx.secretBindings);
        const boundVersion = await bindings.set({ kind: 'CONFIG_NODE', id: current.id, slot: 'value' }, change.secretRef, expectedNodeVersion);
        if (boundVersion !== expectedNodeVersion + 1) throw new TenantError('VERSION_CONFLICT');
        expectedNodeVersion = boundVersion; expectedScopeVersion++;
      }
      const result = await tx.configNodes.updateNode(scope, current.id, nodeChange, expectedNodeVersion, expectedScopeVersion);
      if (result.scopeVersion !== expectedScopeVersion + 1) throw new TenantError('VERSION_CONFLICT');
      const eventId = this.nextId(); const occurredAt = this.clock.now(); const aggregateId = scopeAggregateId(scope);
      await tx.appendAudit({ eventId, aggregateId, aggregateVersion: result.scopeVersion, actorId: actor.subjectId, action: 'config.node.update', requestId: input.requestId ?? eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: result.scopeVersion, type: 'config.node.updated', payload: { scope: aggregateId, nodeId: current.id }, occurredAt });
      return result.node;
    });
  }

  async updateGroup(actor: TenantContext, command: UpdateConfigGroupCommand): Promise<ConfigGroupNode> {
    actor = snapshotActorContext(actor);
    if (!command || (command.name === undefined && command.orderKey === undefined) ||
        (command.name !== undefined && (typeof command.name !== 'string' || !command.name.trim() || command.name.trim().length > 200)) ||
        (command.orderKey !== undefined && !validName(command.orderKey))) throw new TenantError('INVALID_INPUT');
    const scope = validateMutation(actor, command.scope, command.groupId, command.expectedNodeVersion, command.expectedScopeVersion);
    return this.mutateGroup(actor, scope, command.groupId, { ...(command.name !== undefined ? { name: command.name.trim() } : {}), ...(command.orderKey !== undefined ? { orderKey: command.orderKey } : {}) }, command.expectedNodeVersion, command.expectedScopeVersion, 'config.group.update');
  }

  async deleteGroup(actor: TenantContext, command: DeleteConfigGroupCommand): Promise<ConfigGroupNode> {
    actor = snapshotActorContext(actor);
    if (!command) throw new TenantError('INVALID_INPUT');
    const raw = ownDataRecord(command, ['scope', 'groupId', 'expectedNodeVersion', 'expectedScopeVersion', 'requestId'], ['scope', 'groupId', 'expectedNodeVersion', 'expectedScopeVersion']);
    const input = Object.freeze({ scope: validateScope(raw.scope as ConfigScope), groupId: raw.groupId as string,
      expectedNodeVersion: raw.expectedNodeVersion as number, expectedScopeVersion: raw.expectedScopeVersion as number,
      ...(raw.requestId === undefined ? {} : { requestId: raw.requestId as string }) });
    const scope = validateMutation(actor, input.scope, input.groupId, input.expectedNodeVersion, input.expectedScopeVersion);
    return this.uow.transaction(async tx => {
      await tx.configNodes.lockScope(scope);
      await this.authorize(actor, scope, 'config:manage');
      const currentScopeVersion = await tx.configNodes.getScopeVersion(scope);
      if (currentScopeVersion !== input.expectedScopeVersion) throw new TenantError('VERSION_CONFLICT');
      const nodes = await tx.configNodes.list(scope);
      const current = nodes.find(node => node.id === input.groupId);
      if (!current || current.type !== 'GROUP' || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== input.expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
      if (nodes.some(node => node.parentId === current.id && node.state !== 'DELETED')) throw new TenantError('INVALID_TREE');
      return this.commitGroupMutation(tx, actor, scope, current, { state: 'DELETED' }, input.expectedNodeVersion, input.expectedScopeVersion, 'config.group.delete', input.requestId);
    });
  }

  async setValue(actor: TenantContext, command: SetConfigValueCommand): Promise<ConfigValueNode> {
    actor = snapshotActorContext(actor);
    if (!command) throw new TenantError('INVALID_INPUT');
    const setting = snapshotConfigValue(command.setting);
    if (setting.mode === 'CLEAR') throw new TenantError('INVALID_INPUT');
    const updated = await this.updateValue(actor, command, setting, 'config.value.set');
    if (!updated) throw new TenantError('VERSION_CONFLICT');
    return updated;
  }

  async setValueWithSecretRef(actor: TenantContext, command: SetConfigSecretCommand, options?: ConfigNodeRequestOptions): Promise<ConfigValueNode> {
    actor = snapshotActorContext(actor);
    if (!command) throw new TenantError('INVALID_INPUT');
    const scope = validateMutation(actor, command.scope, command.nodeId, command.expectedNodeVersion, command.expectedScopeVersion);
    const input = Object.freeze({ nodeId: command.nodeId, expectedNodeVersion: command.expectedNodeVersion,
      expectedScopeVersion: command.expectedScopeVersion });
    const secretRef = validateSecretRef(command.secretRef);
    const request = snapshotRequestOptions(options);
    return this.uow.transaction(async tx => {
      await tx.configNodes.lockScope(scope);
      await this.authorize(actor, scope, 'config:manage');
      const idempotency = request?.idempotency
        ? await claimConfigNodeIdempotency(tx, actor, scope, request.idempotency, 'node.value.secret.set') : null;
      if (idempotency?.status === 'COMPLETE') {
        return readConfigNodeResult(await tx.configNodes.list(scope), idempotency.resultRef, 'VALUE') as ConfigValueNode;
      }
      const scopeVersion = await tx.configNodes.getScopeVersion(scope);
      if (scopeVersion !== input.expectedScopeVersion) throw new TenantError('VERSION_CONFLICT');
      const current = (await tx.configNodes.list(scope)).find(node => node.id === input.nodeId);
      if (!current || current.type !== 'VALUE' || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== input.expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
      const bindings = requireConfigSecretBindings(tx.secretBindings);
      const owner: ConfigSecretOwner = { kind: 'CONFIG_NODE', id: current.id, slot: 'value' };
      let nodeVersion = current.version;
      let expectedScopeVersion = input.expectedScopeVersion;
      let node = current;
      if (!current.secretConfigured) {
        const prepared = await tx.configNodes.updateValue(scope, current.id, { mode: 'SET', value: null }, current.version, expectedScopeVersion);
        if (!prepared.node || prepared.scopeVersion !== expectedScopeVersion + 1) throw new TenantError('VERSION_CONFLICT');
        node = prepared.node;
        nodeVersion = node.version;
        expectedScopeVersion = prepared.scopeVersion;
      }
      const ownerVersion = await bindings.getOwnerVersion(owner);
      if (ownerVersion !== nodeVersion) throw new TenantError('VERSION_CONFLICT');
      const boundVersion = await bindings.set(owner, secretRef, ownerVersion);
      const finalScopeVersion = await tx.configNodes.getScopeVersion(scope);
      if (finalScopeVersion !== expectedScopeVersion + 1) throw new TenantError('VERSION_CONFLICT');
      const persisted: ConfigValueNode = { ...node, version: boundVersion, setting: { mode: 'SET', value: null }, secretConfigured: true };
      const eventId = requireValidId(this.nextId()); const occurredAt = this.clock.now(); const aggregateId = scopeAggregateId(scope);
      await tx.appendAudit({ eventId, aggregateId, aggregateVersion: finalScopeVersion, actorId: actor.subjectId, action: 'config.value.secret.set', requestId: request?.requestId ?? eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: finalScopeVersion, type: 'config.value.secret.set', payload: { scope: aggregateId, nodeId: current.id }, occurredAt });
      if (idempotency?.status === 'CLAIMED') {
        await tx.idempotency!.completeIdempotency(idempotency.key, idempotency.inputHash, idempotency.ownerToken, current.id);
      }
      return persisted;
    });
  }

  async clearValue(actor: TenantContext, command: UpdateConfigValueCommand): Promise<ConfigValueNode> {
    actor = snapshotActorContext(actor);
    const updated = await this.updateValue(actor, command, { mode: 'CLEAR' }, 'config.value.clear');
    if (!updated) throw new TenantError('VERSION_CONFLICT');
    return updated;
  }

  async unsetValue(actor: TenantContext, command: UpdateConfigValueCommand): Promise<null> {
    actor = snapshotActorContext(actor);
    await this.updateValue(actor, command, null, 'config.value.unset');
    return null;
  }

  private async create<T extends ConfigNode>(actor: TenantContext, command: CreateNodeCommand, build: (id: string) => T, options?: ConfigNodeRequestOptions): Promise<T> {
    const request = snapshotRequestOptions(options);
    return this.uow.transaction(async tx => {
      await tx.configNodes.lockScope(command.scope);
      await this.authorize(actor, command.scope, 'config:manage');
      const idempotency = request?.idempotency ? await claimConfigNodeIdempotency(tx, actor, command.scope, request.idempotency) : null;
      if (idempotency?.status === 'COMPLETE') return readConfigNodeResult(await tx.configNodes.list(command.scope), idempotency.resultRef, build(idempotency.resultRef).type) as T;
      const currentVersion = await tx.configNodes.getScopeVersion(command.scope);
      if (currentVersion !== command.expectedScopeVersion) throw new TenantError('VERSION_CONFLICT');
      const existing = await tx.configNodes.list(command.scope);
      if (command.parentId !== null) {
        const parent = existing.find(node => node.id === command.parentId);
        if (!parent || parent.type !== 'GROUP' || parent.state !== 'ACTIVE') throw new TenantError('INVALID_TREE');
      }
      const id = this.nextId();
      if (!validName(id)) throw new TenantError('INVALID_INPUT');
      const node = build(id);
      validateConfigTree([...existing, node]);
      const nextVersion = await tx.configNodes.insert(node, command.expectedScopeVersion);
      if (nextVersion !== currentVersion + 1) throw new TenantError('VERSION_CONFLICT');
      const eventId = this.nextId();
      const occurredAt = this.clock.now();
      const scopeId = scopeAggregateId(command.scope);
      await tx.appendAudit({ eventId, aggregateId: scopeId, aggregateVersion: nextVersion, actorId: actor.subjectId, action: 'config.node.create', requestId: request?.requestId ?? eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId: scopeId, aggregateVersion: nextVersion, type: 'config.node.created', payload: { scope: scopeId, nodeId: id, nodeType: node.type }, occurredAt });
      if (idempotency?.status === 'CLAIMED') await tx.idempotency!.completeIdempotency(idempotency.key,idempotency.inputHash,idempotency.ownerToken,id);
      return node;
    });
  }

  private async updateValue(actor: TenantContext, command: UpdateConfigValueCommand, setting: ConfigValue | null, action: string): Promise<ConfigValueNode | null> {
    const input = ownDataRecord(command, ['scope', 'nodeId', 'expectedNodeVersion', 'expectedScopeVersion', 'requestId', 'setting'], ['scope', 'nodeId', 'expectedNodeVersion', 'expectedScopeVersion']);
    const scope = validateScope(input.scope as ConfigScope);
    const nodeId = input.nodeId as string;
    const expectedNodeVersionInput = input.expectedNodeVersion as number;
    const expectedScopeVersionInput = input.expectedScopeVersion as number;
    const requestId = input.requestId as string | undefined;
    if (!validName(nodeId) || !Number.isSafeInteger(expectedNodeVersionInput) || expectedNodeVersionInput < 1 ||
        !Number.isSafeInteger(expectedScopeVersionInput) || expectedScopeVersionInput < 1 || !actor || !validName(actor.subjectId) ||
        requestId !== undefined && !validName(requestId)) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.configNodes.lockScope(scope);
      await this.authorize(actor, scope, 'config:manage');
      const scopeVersion = await tx.configNodes.getScopeVersion(scope);
      if (scopeVersion !== expectedScopeVersionInput) throw new TenantError('VERSION_CONFLICT');
      const nodes = await tx.configNodes.list(scope);
      const current = nodes.find(node => node.id === nodeId);
      if (!current || current.type !== 'VALUE' || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== expectedNodeVersionInput) throw new TenantError('VERSION_CONFLICT');
      if (setting !== null) {
        const snapshot = snapshotConfigValue(setting);
        const replacement: ConfigValueNode = { ...current, setting: snapshot, secretConfigured: false,
          version: current.version + 1 };
        const replaced = nodes.map(node => node.id === current.id ? replacement : node);
        validateConfigTree(replaced);
      }
      let expectedNodeVersion = expectedNodeVersionInput;
      let expectedScopeVersion = expectedScopeVersionInput;
      if (current.secretConfigured) {
        const bindings = requireConfigSecretBindings(tx.secretBindings);
        const owner: ConfigSecretOwner = { kind: 'CONFIG_NODE', id: current.id, slot: 'value' };
        const ownerVersion = await bindings.getOwnerVersion(owner);
        if (ownerVersion !== expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
        const nextVersion = await bindings.delete(owner, ownerVersion);
        if (nextVersion !== expectedNodeVersion + 1) throw new TenantError('VERSION_CONFLICT');
        expectedNodeVersion = nextVersion;
        expectedScopeVersion += 1;
      }
      const result = await tx.configNodes.updateValue(scope, current.id, setting, expectedNodeVersion, expectedScopeVersion);
      const expectedResultScopeVersion = scopeVersion + (current.secretConfigured ? 2 : 1);
      if (result.scopeVersion !== expectedResultScopeVersion) throw new TenantError('VERSION_CONFLICT');
      const eventId = this.nextId();
      const occurredAt = this.clock.now();
      const aggregateId = scopeAggregateId(scope);
      let eventType: string;
      if (setting === null) eventType = 'config.value.unset';
      else if (setting.mode === 'CLEAR') eventType = 'config.value.cleared';
      else eventType = 'config.value.set';
      await tx.appendAudit({ eventId, aggregateId, aggregateVersion: result.scopeVersion, actorId: actor.subjectId, action, requestId: requestId ?? eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: result.scopeVersion, type: eventType,
        payload: { scope: aggregateId, nodeId: current.id }, occurredAt });
      return result.node;
    });
  }

  private async mutateGroup(actor: TenantContext, scope: ConfigScope, groupId: string, change: { readonly name?: string; readonly orderKey?: string }, expectedNodeVersion: number, expectedScopeVersion: number, action: string): Promise<ConfigGroupNode> {
    return this.uow.transaction(async tx => {
      await tx.configNodes.lockScope(scope);
      await this.authorize(actor, scope, 'config:manage');
      const currentScopeVersion = await tx.configNodes.getScopeVersion(scope);
      if (currentScopeVersion !== expectedScopeVersion) throw new TenantError('VERSION_CONFLICT');
      const current = (await tx.configNodes.list(scope)).find(node => node.id === groupId);
      if (!current || current.type !== 'GROUP' || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== expectedNodeVersion) throw new TenantError('VERSION_CONFLICT');
      return this.commitGroupMutation(tx, actor, scope, current, change, expectedNodeVersion, expectedScopeVersion, action);
    });
  }

  private async commitGroupMutation(tx: Parameters<Parameters<ConfigNodeUnitOfWork['transaction']>[0]>[0], actor: TenantContext, scope: ConfigScope, current: ConfigGroupNode,
    change: { readonly name?: string; readonly orderKey?: string; readonly state?: 'ACTIVE' | 'INACTIVE' | 'DELETED' }, expectedNodeVersion: number, expectedScopeVersion: number, action: string, requestId?: string): Promise<ConfigGroupNode> {
    const next = { ...current, ...change, version: current.version + 1 };
    validateConfigTree((await tx.configNodes.list(scope)).map(node => node.id === current.id ? next : node));
    const result = await tx.configNodes.updateGroup(scope, current.id, change, expectedNodeVersion, expectedScopeVersion);
    if (result.scopeVersion !== expectedScopeVersion + 1) throw new TenantError('VERSION_CONFLICT');
    const eventId = this.nextId(); const occurredAt = this.clock.now(); const aggregateId = scopeAggregateId(scope);
    await tx.appendAudit({ eventId, aggregateId, aggregateVersion: result.scopeVersion, actorId: actor.subjectId, action, requestId: requestId ?? eventId, occurredAt });
    await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: result.scopeVersion, type: action === 'config.group.delete' ? 'config.group.deleted' : 'config.group.updated',
      payload: { scope: aggregateId, nodeId: current.id }, occurredAt });
    return result.node;
  }

  private async authorize(actor: TenantContext, scope: ConfigScope, action: string): Promise<void> {
    if (scope.type === 'PLATFORM') await this.authorization.checkPlatform(actor, action);
    else await this.authorization.checkManagement(actor, scope.tenantId, action);
  }
}

function validateCommand(actor: TenantContext, command: CreateNodeCommand): CreateNodeCommand {
  if (!actor || !validName(actor.subjectId) || !command || typeof command.name !== 'string' || !command.name.trim() || command.name.trim().length > 200 ||
      !validName(command.orderKey) || !Number.isSafeInteger(command.expectedScopeVersion) || command.expectedScopeVersion < 1 ||
      (command.parentId !== null && !validName(command.parentId))) throw new TenantError('INVALID_INPUT');
  return { scope: validateScope(command.scope), parentId: command.parentId, name: command.name.trim(), orderKey: command.orderKey, expectedScopeVersion: command.expectedScopeVersion };
}
function validateScope(scope: ConfigScope): ConfigScope {
  if (!scope || (scope.type !== 'PLATFORM' && !(scope.type === 'TENANT' && validName(scope.tenantId)))) throw new TenantError('INVALID_INPUT');
  return scope.type === 'PLATFORM' ? { type: 'PLATFORM' } : { type: 'TENANT', tenantId: scope.tenantId };
}
function validateMutation(actor: TenantContext, inputScope: ConfigScope, id: string, nodeVersion: number, scopeVersion: number): ConfigScope {
  if (!actor || !validName(actor.subjectId) || !validName(id) || !Number.isSafeInteger(nodeVersion) || nodeVersion < 1 || !Number.isSafeInteger(scopeVersion) || scopeVersion < 1) throw new TenantError('INVALID_INPUT');
  return validateScope(inputScope);
}
function snapshotPatchConfigNodeCommand(value: unknown): PatchConfigNodeCommand {
  const input = ownDataRecord(value, ['scope', 'nodeId', 'expectedNodeVersion', 'expectedScopeVersion', 'requestId', 'change'],
    ['scope', 'nodeId', 'expectedNodeVersion', 'expectedScopeVersion', 'change']);
  const rawChange = ownDataRecord(input.change, ['parentId', 'name', 'orderKey', 'namespace', 'key', 'setting', 'secretRef'], []);
  const setting = rawChange.setting === undefined ? undefined : snapshotConfigValue(rawChange.setting as ConfigValue);
  const change = Object.freeze({
    ...(rawChange.parentId === undefined ? {} : { parentId: rawChange.parentId as string | null }),
    ...(rawChange.name === undefined ? {} : { name: rawChange.name as string }),
    ...(rawChange.orderKey === undefined ? {} : { orderKey: rawChange.orderKey as string }),
    ...(rawChange.namespace === undefined ? {} : { namespace: rawChange.namespace as string }),
    ...(rawChange.key === undefined ? {} : { key: rawChange.key as string }),
    ...(setting === undefined ? {} : { setting }),
    ...(rawChange.secretRef === undefined ? {} : { secretRef: rawChange.secretRef as OpaqueSecretRef }),
  });
  return Object.freeze({
    scope: validateScope(input.scope as ConfigScope),
    nodeId: input.nodeId as string,
    expectedNodeVersion: input.expectedNodeVersion as number,
    expectedScopeVersion: input.expectedScopeVersion as number,
    ...(input.requestId === undefined ? {} : { requestId: input.requestId as string }),
    change,
  });
}
function ownDataRecord(value: unknown, allowed: readonly string[], required: readonly string[]): Record<string, unknown> {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !allowed.includes(key)) throw new Error();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !('value' in descriptor)) throw new Error();
      result[key] = descriptor.value;
    }
    if (required.some(key => !Object.hasOwn(result, key))) throw new Error();
    return result;
  } catch { throw new TenantError('INVALID_INPUT'); }
}
function validName(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.trim() === value; }
function scopeAggregateId(scope: ConfigScope): string { return scope.type === 'PLATFORM' ? 'config:platform' : `config:tenant:${scope.tenantId}`; }
function requireConfigSecretBindings(bindings: Pick<SecretBindingRepository, 'getOwnerVersion' | 'set' | 'delete'> | undefined): Pick<SecretBindingRepository, 'getOwnerVersion' | 'set' | 'delete'> {
  if (!bindings) throw new TenantError('CONFLICT');
  return bindings;
}
function validateSecretRef(value: unknown): OpaqueSecretRef {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > 2048) throw new TenantError('INVALID_INPUT');
  return value as OpaqueSecretRef;
}
function snapshotRequestOptions(options: ConfigNodeRequestOptions | undefined): ConfigNodeRequestOptions | undefined {
  if (options === undefined) return undefined;
  const input = ownDataRecord(options, ['requestId', 'idempotency'], []);
  const requestId = input.requestId as string | undefined;
  let idempotency: ConfigNodeRequestOptions['idempotency'];
  if (input.idempotency !== undefined) {
    const raw = ownDataRecord(input.idempotency, ['key', 'inputHash'], ['key', 'inputHash']);
    if (!validName(raw.key) || raw.key.length > 200 || typeof raw.inputHash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.inputHash)) {
      throw new TenantError('INVALID_INPUT');
    }
    idempotency = Object.freeze({ key: raw.key, inputHash: raw.inputHash });
  }
  if (requestId !== undefined && !validName(requestId)) throw new TenantError('INVALID_INPUT');
  return Object.freeze({ ...(requestId === undefined ? {} : { requestId }), ...(idempotency ? { idempotency } : {}) });
}
type ConfigNodeIdempotencyClaim =
  | { readonly status: 'CLAIMED'; readonly key: RequestIdempotencyKey; readonly inputHash: string; readonly ownerToken: string }
  | { readonly status: 'COMPLETE'; readonly resultRef: string };

async function claimConfigNodeIdempotency(
  tx: Parameters<Parameters<ConfigNodeUnitOfWork['transaction']>[0]>[0],
  actor: TenantContext,
  scope: ConfigScope,
  input: NonNullable<ConfigNodeRequestOptions['idempotency']>,
  operation = 'node.create',
): Promise<ConfigNodeIdempotencyClaim> {
  if (!tx.idempotency) throw new TenantError('CONFLICT');
  const scopeId = scope.type === 'PLATFORM' ? 'PLATFORM' : 'TENANT:' + scope.tenantId;
  const key: RequestIdempotencyKey = { subjectId: actor.subjectId, scope: 'config:' + scopeId, operation, key: input.key };
  const claim = await tx.idempotency.claimIdempotency(key,input.inputHash);
  if (claim.status === 'IN_PROGRESS') throw new TenantError('CONFLICT');
  return claim.status === 'COMPLETE' ? claim : { status:'CLAIMED',key,inputHash:input.inputHash,ownerToken:claim.ownerToken };
}

function readConfigNodeResult(nodes: readonly ConfigNode[], id: string, expectedType: ConfigNode['type']): ConfigNode {
  const node = nodes.find(candidate => candidate.id === id);
  if (!node || node.type !== expectedType) throw new TenantError('CONFLICT');
  return node;
}

function requireValidId(value: string): string { if (!validName(value)) throw new TenantError('INVALID_INPUT'); return value; }
function encodeConfigNodeCursor(scope: ConfigScope, id: string): string {
  return encodeURIComponent(JSON.stringify({ version: 1, scope: scope.type === 'PLATFORM' ? 'PLATFORM' : `TENANT:${scope.tenantId}`, id }));
}
function decodeConfigNodeCursor(cursor: string, scope: ConfigScope): string {
  try {
    const decoded: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error();
    const value = decoded as Record<string, unknown>;
    const scopeId = scope.type === 'PLATFORM' ? 'PLATFORM' : `TENANT:${scope.tenantId}`;
    if (Object.keys(value).length !== 3 || value.version !== 1 || value.scope !== scopeId || !validName(value.id)) throw new Error();
    return value.id;
  } catch { throw new TenantError('INVALID_INPUT'); }
}
