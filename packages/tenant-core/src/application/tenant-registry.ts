import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { Tenant, TenantReadView, TenantTreeReadView, IsolationMode } from '../model/tenant.js';
import type { TenantContext } from '../model/identity.js';
import type { AuthorizationPort, Clock, TenantTreePagePosition, UnitOfWork } from '../ports/index.js';
import { assertCreateUnder } from '../policies/tenant-tree.js';
/**
 * @deprecated Retained for TenantRegistry constructor source compatibility. Authorization is checked
 * through the transaction-scoped management port instead.
 */
export interface TenantRegistryAuthorization extends Pick<AuthorizationPort, 'checkManagement'> {
  checkPlatform(actor: TenantContext, action: string): Promise<void>;
}
export interface CreateTenantCommand { readonly name: string; readonly parentId: string | null; readonly isolationMode: IsolationMode; }
export interface UpdateTenantMetadataCommand {
  readonly expectedVersion: number;
  readonly name?: string;
  readonly orderKey?: string;
  readonly description?: string;
  readonly requestId?: string;
}
export interface ManagedTenantPage { readonly items: readonly TenantReadView[]; readonly nextCursor: string | null; }
export type TenantTreeRelation = 'ancestors' | 'descendants' | 'children';
export interface TenantTreePage { readonly items: readonly TenantTreeReadView[]; readonly nextCursor: string | null; }
export class TenantRegistry {
  /**
   * @param _authorization Deprecated compatibility parameter; ignored. `tx.management` is the authoritative
   * authorization port because checks must share the transaction and its locks with the operation.
   */
  constructor(private readonly uow: UnitOfWork, _authorization: TenantRegistryAuthorization, private readonly nextId: () => string, private readonly clock: Clock, private readonly maxDepth = 64) {}
  async createTenant(actor: TenantContext, command: CreateTenantCommand): Promise<TenantReadView> {
    const inputActor = snapshotTenantContext(actor);
    const input = snapshotCreateTenantCommand(command);
    if (!input) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      if (input.parentId === null) await tx.management.checkPlatform(inputActor, 'tenant:create-root');
      else await tx.management.checkManagement(inputActor, input.parentId, 'tenant:create-child');
      const lineage: string[] = [];
      if (input.parentId !== null) {
        const parent = await tx.tenants.get(input.parentId);
        if (!parent) throw new TenantError('NOT_FOUND');
        if (['ARCHIVED', 'PURGING', 'PURGED'].includes(parent.localState)) throw new TenantError('INVALID_PARENT_STATE');
        const ancestors = await tx.tenants.listAncestors(parent.id, this.maxDepth);
        let expected = parent.parentId;
        for (const ancestor of ancestors) {
          if (ancestor.id !== expected) throw new TenantError('INVALID_TREE');
          expected = ancestor.parentId;
        }
        if (expected !== null) throw new TenantError('INVALID_TREE');
        lineage.push(parent.id, ...ancestors.map(t => t.id));
      }
      const id = this.nextId();
      assertCreateUnder(id, lineage, this.maxDepth);
      const tenant: Tenant = { id, parentId: input.parentId, name: input.name, isolationMode: input.isolationMode, localState: 'INACTIVE', provisioningState: 'PENDING', version: 1 };
      await tx.tenants.insert(tenant);
      await tx.tenants.insertClosure(id, input.parentId, lineage);
      const eventId = this.nextId();
      const occurredAt = this.clock.now();
      await tx.appendAudit({ eventId, aggregateId: id, aggregateVersion: 1, actorId: inputActor.subjectId, action: 'tenant.create', requestId: eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId: id, aggregateVersion: 1, type: 'tenant.created', payload: { tenantId: id }, occurredAt });
      const readView = await tx.tenants.getReadView(id);
      if (!readView) throw new TenantError('NOT_FOUND');
      return readView;
    });
  }
  async getTenant(actor: TenantContext, id: string): Promise<TenantReadView> {
    actor = snapshotActorContext(actor);
    if (!validIdentifier(id)) throw new TenantError('INVALID_INPUT');
    const inputActor = snapshotTenantContext(actor);
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTreeShared();
      await tx.management.checkManagement(inputActor, id, 'tenant:read');
      const tenant = await tx.tenants.getReadView(id);
      if (!tenant) throw new TenantError('NOT_FOUND');
      return tenant;
    });
  }
  async updateTenantMetadata(actor: TenantContext, id: string, command: UpdateTenantMetadataCommand): Promise<TenantReadView> {
    actor = snapshotActorContext(actor);
    if (!validIdentifier(id)) throw new TenantError('INVALID_INPUT');
    const inputActor = snapshotTenantContext(actor);
    const input = snapshotUpdateTenantMetadataCommand(command);
    if (!input) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(inputActor);
      await tx.management.checkManagement(inputActor, id, 'tenant:manage');
      const current = await tx.tenants.get(id);
      if (!current) throw new TenantError('NOT_FOUND');
      if (current.version !== input.expectedVersion) throw new TenantError('VERSION_CONFLICT');
      const updated: Tenant = {
        ...current,
        ...(input.name === undefined ? {} : { name: input.name.trim() }),
        ...(input.orderKey === undefined ? {} : { orderKey: input.orderKey.trim() }),
        ...(input.description === undefined ? {} : { description: input.description }),
        version: current.version + 1,
      };
      await tx.tenants.updateVersioned(updated, current.version);
      const eventId = this.nextId();
      const occurredAt = this.clock.now();
      await tx.appendAudit({ eventId, aggregateId: id, aggregateVersion: updated.version, actorId: inputActor.subjectId,
        action: 'tenant.metadata.updated', requestId: input.requestId ?? eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId: id, aggregateVersion: updated.version, type: 'tenant.metadata.updated',
        payload: { aggregateId: id }, occurredAt });
      const readView = await tx.tenants.getReadView(id);
      if (!readView) throw new TenantError('NOT_FOUND');
      return readView;
    });
  }
  async listManaged(actor: TenantContext, limit = 20, cursor?: string, filters: ManagedFilters = {}): Promise<ManagedTenantPage> {
    const inputActor = snapshotTenantContext(actor);
    if (!inputActor.subjectId || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 1_024)) throw new TenantError('INVALID_INPUT');
    const inputFilters = snapshotManagedFilters(filters);
    if (!inputFilters) throw new TenantError('INVALID_INPUT');
    const afterTenantId = cursor === undefined ? null : decodeManagedCursor(cursor, inputFilters);
    return this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(inputActor);
      await tx.tenants.lockTreeShared();
      const rows = await tx.tenants.listManaged(inputActor.subjectId, 'tenant:read', afterTenantId, limit + 1, inputFilters);
      const items = rows.slice(0, limit);
      return { items, nextCursor: rows.length > limit ? encodeManagedCursor(items[items.length - 1]!.id, inputFilters) : null };
    });
  }
  async listTreePage(actor: TenantContext, id: string, relation: TenantTreeRelation, includeSelf: boolean,
    limit = 20, cursor?: string): Promise<TenantTreePage> {
    actor = snapshotActorContext(actor);
    if (!validIdentifier(id) || !['ancestors', 'descendants', 'children'].includes(relation) || typeof includeSelf !== 'boolean' ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 1_024)) {
      throw new TenantError('INVALID_INPUT');
    }
    const inputActor = snapshotTenantContext(actor);
    const after = cursor === undefined ? null : decodeTreeCursor(cursor, id, relation, includeSelf);
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTreeShared();
      await tx.management.checkManagement(inputActor, id, 'tenant:read-tree');
      if (!await tx.tenants.get(id)) throw new TenantError('NOT_FOUND');
      const treeVersion = await tx.tenants.getTreeVersion();
      if (after !== null && after.treeVersion !== treeVersion) throw new TenantError('INVALID_INPUT');
      const position = after === null ? null : { id: after.id, depth: after.depth };
      const rows = await tx.tenants.listTreePage(id, relation, includeSelf, position, limit + 1);
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      if (rows.length > limit && (!last || !Number.isSafeInteger(last.depth) || last.depth < 0)) throw new TenantError('INVALID_TREE');
      return { items, nextCursor: rows.length > limit ? encodeTreeCursor(id, relation, includeSelf, treeVersion, last!.id, last!.depth) : null };
    });
  }
  async rebuildClosure(actor: TenantContext): Promise<void> {
    const inputActor = snapshotTenantContext(actor);
    await this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.management.checkPlatform(inputActor, 'tenant:rebuild-closure');
      const version = await tx.tenants.rebuildClosure(this.maxDepth);
      const eventId = this.nextId();
      const occurredAt = this.clock.now();
      await tx.appendAudit({ eventId, aggregateId: 'tenant-registry', aggregateVersion: version, actorId: inputActor.subjectId, action: 'tenant.rebuild-closure', requestId: eventId, occurredAt });
      await tx.appendOutbox({ eventId, aggregateId: 'tenant-registry', aggregateVersion: version, type: 'tenant.closure-rebuilt', payload: { treeVersion: version }, occurredAt });
    });
  }
}

function snapshotTenantContext(value: unknown): TenantContext {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const fields = ['subjectId', 'sessionRef', 'identityVersion', 'verifiedAt', 'selectedTenantId'] as const;
    const snapshot: Record<string, unknown> = {};
    for (const field of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error();
      snapshot[field] = descriptor.value;
    }
    return Object.freeze(snapshot) as unknown as TenantContext;
  } catch { throw new TenantError('INVALID_INPUT'); }
}

function snapshotCreateTenantCommand(value: unknown): CreateTenantCommand | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const name = Object.getOwnPropertyDescriptor(value, 'name');
    const parentId = Object.getOwnPropertyDescriptor(value, 'parentId');
    const isolationMode = Object.getOwnPropertyDescriptor(value, 'isolationMode');
    if (!name || !('value' in name) || !name.enumerable || !parentId || !('value' in parentId) || !parentId.enumerable ||
        !isolationMode || !('value' in isolationMode) || !isolationMode.enumerable) return null;
    const rawName: unknown = name.value;
    const rawParentId: unknown = parentId.value;
    const rawIsolationMode: unknown = isolationMode.value;
    if (typeof rawName !== 'string' || rawParentId !== null && !validIdentifier(rawParentId) ||
        rawIsolationMode !== 'SHARED' && rawIsolationMode !== 'DEDICATED') return null;
    const normalizedName = rawName.trim();
    if (!normalizedName || normalizedName.length > 200) return null;
    return Object.freeze({ name: normalizedName, parentId: rawParentId, isolationMode: rawIsolationMode });
  } catch { return null; }
}

function snapshotUpdateTenantMetadataCommand(value: unknown): UpdateTenantMetadataCommand | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const keys = ['expectedVersion', 'name', 'orderKey', 'description', 'requestId'] as const;
    const snapshot: Record<string, unknown> = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      if (!descriptor.enumerable || !('value' in descriptor)) return null;
      snapshot[key] = descriptor.value;
    }
    const expectedVersion = snapshot.expectedVersion;
    const name = snapshot.name;
    const orderKey = snapshot.orderKey;
    const description = snapshot.description;
    const requestId = snapshot.requestId;
    if (!Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 1 ||
        name === undefined && orderKey === undefined && description === undefined ||
        name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 200) ||
        orderKey !== undefined && (typeof orderKey !== 'string' || !orderKey.trim() || orderKey.trim().length > 200) ||
        description !== undefined && (typeof description !== 'string' || description.length > 2_000) ||
        requestId !== undefined && !validIdentifier(requestId)) return null;
    return Object.freeze({ expectedVersion: expectedVersion as number,
      ...(name === undefined ? {} : { name: name as string }),
      ...(orderKey === undefined ? {} : { orderKey: orderKey as string }),
      ...(description === undefined ? {} : { description: description as string }),
      ...(requestId === undefined ? {} : { requestId: requestId as string }) });
  } catch { return null; }
}

function snapshotManagedFilters(value: unknown): ManagedFilters | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const allowed = ['search', 'localState', 'provisioningState', 'isolationMode'] as const;
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== 'string' || !allowed.includes(key as typeof allowed[number]))) return null;
    const snapshot: Record<string, unknown> = {};
    for (const key of allowed) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      if (!descriptor.enumerable || !('value' in descriptor)) return null;
      if (descriptor.value !== undefined) snapshot[key] = descriptor.value;
    }
    const { search, localState, provisioningState, isolationMode } = snapshot;
    if (search !== undefined && (typeof search !== 'string' || !search.trim() || search.trim() !== search || search.length > 100) ||
        localState !== undefined && !['ACTIVE', 'INACTIVE', 'ARCHIVED', 'PURGING', 'PURGED'].includes(String(localState)) ||
        provisioningState !== undefined && !['PENDING', 'PROVISIONING', 'READY', 'FAILED'].includes(String(provisioningState)) ||
        isolationMode !== undefined && !['SHARED', 'DEDICATED'].includes(String(isolationMode))) return null;
    return Object.freeze(snapshot) as ManagedFilters;
  } catch { return null; }
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

type ManagedFilters = {
  readonly search?: string; readonly localState?: Tenant['localState'];
  readonly provisioningState?: Tenant['provisioningState']; readonly isolationMode?: Tenant['isolationMode'];
};

function encodeManagedCursor(id: string, filters: ManagedFilters): string {
  return encodeURIComponent(JSON.stringify({ version: 1, id, filters: canonicalFilters(filters) }));
}

function decodeManagedCursor(cursor: string, filters: ManagedFilters): string {
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).length !== 3 || value.version !== 1 || !validIdentifier(value.id) ||
        !value.filters || typeof value.filters !== 'object' || Array.isArray(value.filters) ||
        JSON.stringify(value.filters) !== JSON.stringify(canonicalFilters(filters))) throw new Error();
    return value.id;
  } catch { throw new TenantError('INVALID_INPUT'); }
}

function canonicalFilters(filters: ManagedFilters): ManagedFilters {
  return {
    ...(filters.search === undefined ? {} : { search: filters.search }),
    ...(filters.localState === undefined ? {} : { localState: filters.localState }),
    ...(filters.provisioningState === undefined ? {} : { provisioningState: filters.provisioningState }),
    ...(filters.isolationMode === undefined ? {} : { isolationMode: filters.isolationMode }),
  };
}

type TreePageCursor = TenantTreePagePosition & { readonly treeVersion: number };

function encodeTreeCursor(tenantId: string, relation: TenantTreeRelation, includeSelf: boolean, treeVersion: number, id: string, depth: number): string {
  return encodeURIComponent(JSON.stringify({ version: 2, tenantId, relation, includeSelf, treeVersion, id, depth }));
}

function decodeTreeCursor(cursor: string, tenantId: string, relation: TenantTreeRelation, includeSelf: boolean): TreePageCursor {
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).length !== 7 || value.version !== 2 || value.tenantId !== tenantId ||
        value.relation !== relation || value.includeSelf !== includeSelf || !validIdentifier(value.id) ||
        !Number.isSafeInteger(value.treeVersion) || (value.treeVersion as number) < 0 ||
        !Number.isSafeInteger(value.depth) || (value.depth as number) < 0) throw new Error();
    return { id: value.id, depth: value.depth as number, treeVersion: value.treeVersion as number };
  } catch { throw new TenantError('INVALID_INPUT'); }
}
