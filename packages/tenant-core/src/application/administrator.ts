import type { TenantContext } from '../model/identity.js';
import type { AdministratorGrant, AdministratorScope } from '../model/administration.js';
import type { Clock, UnitOfWork } from '../ports/index.js';
import { TenantError } from '../model/error.js';
import { managementEvent } from './management-event.js';
import { snapshotActorContext } from './actor-context.js';
export type GrantAdministratorCommand = Omit<AdministratorGrant, 'id' | 'state' | 'version'>;
export interface GrantAdministratorRequestOptions {
  readonly requestId?: string;
  readonly idempotency?: { readonly key: string; readonly inputHash: string };
}
export interface AdministratorPage {
  readonly items: readonly AdministratorGrant[];
  readonly nextCursor: string | null;
}
export interface AdministratorMutationOptions {
  readonly tenantId: string;
  readonly expectedVersion: number;
  readonly requestId?: string;
}
export interface UpdateAdministratorCommand extends AdministratorMutationOptions {
  readonly subjectId?: string;
  readonly actions?: readonly string[];
}
export class AdministratorService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string, private readonly clock: Clock) {}
  async grantAdministrator(actor: TenantContext, command: GrantAdministratorCommand, options?: GrantAdministratorRequestOptions): Promise<AdministratorGrant> {
    actor = snapshotActorContext(actor);
    const input = snapshotGrantAdministratorCommand(command);
    if (!input) throw new TenantError('INVALID_INPUT');
    const request = snapshotGrantAdministratorOptions(options);
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree(); await tx.identities.verifyIdentity(actor);
      if (input.scope.type === 'PLATFORM') {
        await tx.management.checkPlatform(actor, 'administrator:grant');
        for (const action of input.actions) await tx.management.checkPlatform(actor, action);
        if (input.isOwner) await tx.management.checkPlatform(actor, 'platform:owner:grant');
      } else {
        await tx.management.checkManagement(actor, input.scope.tenantId, 'administrator:grant');
        for (const action of input.actions) await tx.management.checkManagement(actor, input.scope.tenantId, action);
      }
      const idempotency = request?.idempotency ? await claimAdministratorIdempotency(tx, actor, input, request.idempotency) : null;
      if (idempotency?.status === 'COMPLETE') return readAdministratorResult(idempotency.resultRef, input);
      const grant: AdministratorGrant = { ...input, id: this.nextId(), state: 'ACTIVE', version: 1 };
      await tx.identities.grantAdministrator(grant);
      await managementEvent(tx, this.nextId, this.clock, actor.subjectId, grant.id, 1, 'administrator.grant', request?.requestId);
      if (idempotency?.status === 'CLAIMED') {
        await tx.idempotency!.completeIdempotency(idempotency.key, idempotency.inputHash, idempotency.ownerToken, JSON.stringify(grant));
      }
      return grant;
    });
  }
  async listTenantAdministrators(actor: TenantContext, tenantId: string, limit = 20, cursor?: string): Promise<AdministratorPage> {
    actor = snapshotActorContext(actor);
    if (!actor?.subjectId || !validAdministratorId(tenantId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TenantError('INVALID_INPUT');
    const afterId = cursor === undefined ? undefined : decodeAdministratorCursor(cursor, tenantId);
    return this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actor);
      await tx.management.checkManagement(actor, tenantId, 'administrator:read');
      if (!await tx.tenants.get(tenantId)) throw new TenantError('NOT_FOUND');
      if (!tx.administratorQueries) throw new TenantError('CONFLICT');
      const rows = await tx.administratorQueries.listAdministratorsByTenantPage(tenantId, limit + 1, afterId);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return Object.freeze({ items: Object.freeze(items), nextCursor: rows.length > limit && last ? encodeAdministratorCursor(tenantId, last.id) : null });
    });
  }
  async updateAdministrator(actor: TenantContext, id: string, command: UpdateAdministratorCommand): Promise<AdministratorGrant> {
    actor = snapshotActorContext(actor);
    const input = snapshotUpdateAdministratorCommand(command);
    if (!validAdministratorId(id) || !input || input.subjectId === undefined && input.actions === undefined) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree(); await tx.identities.verifyIdentity(actor);
      const current = await tx.identities.getAdministrator(id);
      if (!current || current.state !== 'ACTIVE' || current.scope.type !== 'SUBTREE' || current.scope.tenantId !== input.tenantId) throw new TenantError('NOT_FOUND');
      if (current.version !== input.expectedVersion) throw new TenantError('VERSION_CONFLICT');
      await tx.management.checkManagement(actor, input.tenantId, 'administrator:grant');
      const actions = input.actions ?? current.actions;
      for (const action of actions) await tx.management.checkManagement(actor, input.tenantId, action);
      if (!tx.identities.updateAdministrator) throw new TenantError('CONFLICT');
      const updated = await tx.identities.updateAdministrator(id, input.tenantId, input.expectedVersion, {
        ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }),
        ...(input.actions === undefined ? {} : { actions: [...input.actions] }),
      });
      await managementEvent(tx, this.nextId, this.clock, actor.subjectId, id, updated.version, 'administrator.update', input.requestId);
      return updated;
    });
  }
  async revokeAdministrator(actor: TenantContext, id: string, options?: AdministratorMutationOptions): Promise<AdministratorGrant> {
    actor = snapshotActorContext(actor);
    const input = snapshotAdministratorMutationOptions(options);
    if (!validAdministratorId(id) || options !== undefined && !input) throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree(); await tx.identities.verifyIdentity(actor);
      const grant = await tx.identities.getAdministrator(id);
      if (!grant) throw new TenantError('NOT_FOUND');
      if (input && (grant.scope.type !== 'SUBTREE' || grant.scope.tenantId !== input.tenantId || grant.state !== 'ACTIVE')) throw new TenantError('NOT_FOUND');
      if (input && grant.version !== input.expectedVersion) throw new TenantError('VERSION_CONFLICT');
      if (grant.scope.type === 'PLATFORM') await tx.management.checkPlatform(actor, 'administrator:revoke');
      else await tx.management.checkManagement(actor, grant.scope.tenantId, 'administrator:revoke');
      if (grant.isOwner) await tx.management.checkPlatform(actor, 'platform:owner:revoke');
      const revoked = await tx.identities.revokeAdministrator(id, grant.version);
      await managementEvent(tx, this.nextId, this.clock, actor.subjectId, id, revoked.version, 'administrator.revoke', input?.requestId);
      return revoked;
    });
  }
}

function snapshotGrantAdministratorCommand(value: unknown): GrantAdministratorCommand | null {
  try {
    if (!hasExactDataKeys(value, ['subjectId', 'scope', 'actions', 'isOwner'])) return null;
    const command = value as Record<string, unknown>;
    const subjectId = command.subjectId;
    const scope = snapshotAdministratorScope(command.scope);
    const actions = snapshotAdministratorActions(command.actions);
    const isOwner = command.isOwner;
    if (!validAdministratorSubject(subjectId) || !scope || !actions || typeof isOwner !== 'boolean' ||
        isOwner && scope.type !== 'PLATFORM') return null;
    return Object.freeze({ subjectId, scope, actions, isOwner });
  } catch { return null; }
}

function snapshotAdministratorScope(value: unknown): AdministratorScope | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== 'string' || !['type', 'tenantId'].includes(key)) ||
        keys.some(key => { const descriptor = Object.getOwnPropertyDescriptor(value, key);
          return !descriptor || !descriptor.enumerable || !('value' in descriptor); })) return null;
    const scope = value as Record<string, unknown>;
    if (scope.type === 'PLATFORM' && keys.length === 1) return Object.freeze({ type: 'PLATFORM' });
    if (scope.type === 'SUBTREE' && keys.length === 2 && validAdministratorId(scope.tenantId)) {
      return Object.freeze({ type: 'SUBTREE', tenantId: scope.tenantId });
    }
    return null;
  } catch { return null; }
}

function snapshotAdministratorActions(value: unknown): readonly string[] | null {
  try {
    if (!Array.isArray(value)) return null;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (!lengthDescriptor || lengthDescriptor.enumerable || !('value' in lengthDescriptor) ||
        !Number.isSafeInteger(lengthDescriptor.value) || lengthDescriptor.value < 1) return null;
    const length = lengthDescriptor.value;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== length + 1 || keys.some(key => key !== 'length' &&
        (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length))) return null;
    const actions: string[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor?.enumerable || !('value' in descriptor) || typeof descriptor.value !== 'string' ||
          !(descriptor.value === '*' || /^[a-z][a-z0-9:-]{0,127}$/.test(descriptor.value))) return null;
      actions.push(descriptor.value);
    }
    if (new Set(actions).size !== actions.length) return null;
    return Object.freeze(actions);
  } catch { return null; }
}

function snapshotUpdateAdministratorCommand(value: unknown): UpdateAdministratorCommand | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const descriptors = new Map<string, PropertyDescriptor>();
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !['tenantId', 'expectedVersion', 'requestId', 'subjectId', 'actions'].includes(key)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !('value' in descriptor)) return null;
      descriptors.set(key, descriptor);
    }
    if (!descriptors.has('tenantId') || !descriptors.has('expectedVersion')) return null;
    const tenantId = descriptors.get('tenantId')!.value;
    const expectedVersion = descriptors.get('expectedVersion')!.value;
    const requestId = descriptors.get('requestId')?.value;
    const subjectId = descriptors.get('subjectId')?.value;
    const rawActions = descriptors.get('actions')?.value;
    const actionsSnapshot = rawActions === undefined ? undefined : snapshotAdministratorActions(rawActions);
    if (!validAdministratorId(tenantId) || !Number.isSafeInteger(expectedVersion) || expectedVersion <= 0 ||
      requestId !== undefined && !validAdministratorId(requestId) ||
      subjectId !== undefined && !validAdministratorSubject(subjectId) ||
      rawActions !== undefined && !actionsSnapshot) return null;
    const actions = actionsSnapshot ?? undefined;
    return Object.freeze({
      tenantId, expectedVersion,
      ...(requestId === undefined ? {} : { requestId }),
      ...(subjectId === undefined ? {} : { subjectId }),
      ...(actions === undefined ? {} : { actions }),
    });
  } catch { return null; }
}

function hasExactDataKeys(value: unknown, allowed: readonly string[]): value is object {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== allowed.length || keys.some(key => typeof key !== 'string' || !allowed.includes(key))) return false;
    return keys.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !!descriptor?.enumerable && 'value' in descriptor;
    });
  } catch { return false; }
}

function snapshotAdministratorMutationOptions(value: AdministratorMutationOptions | undefined): AdministratorMutationOptions | undefined | null {
  if (value === undefined) return undefined;
  try {
    const input = administratorDataRecord(value, ['tenantId', 'expectedVersion', 'requestId'], ['tenantId', 'expectedVersion']);
    if (!validAdministratorId(input.tenantId) || !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) <= 0 ||
        input.requestId !== undefined && !validAdministratorId(input.requestId)) return null;
    return Object.freeze({ tenantId: input.tenantId, expectedVersion: input.expectedVersion as number,
      ...(input.requestId === undefined ? {} : { requestId: input.requestId as string }) });
  } catch { return null; }
}

function validAdministratorSubject(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}


function validAdministratorId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

function encodeAdministratorCursor(tenantId: string, id: string): string {
  return encodeURIComponent(JSON.stringify({ version: 1, tenantId, id }));
}

function decodeAdministratorCursor(cursor: string, tenantId: string): string {
  if (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 1_024) throw new TenantError('INVALID_INPUT');
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).length !== 3 || value.version !== 1 || value.tenantId !== tenantId || !validAdministratorId(value.id)) throw new Error();
    return value.id;
  } catch { throw new TenantError('INVALID_INPUT'); }
}

type AdministratorIdempotencyClaim =
  | { readonly status: 'CLAIMED'; readonly key: { readonly subjectId: string; readonly scope: string; readonly operation: string; readonly key: string }; readonly inputHash: string; readonly ownerToken: string }
  | { readonly status: 'COMPLETE'; readonly resultRef: string };

async function claimAdministratorIdempotency(tx: Parameters<Parameters<UnitOfWork['transaction']>[0]>[0], actor: TenantContext,
  command: GrantAdministratorCommand, input: NonNullable<GrantAdministratorRequestOptions['idempotency']>): Promise<AdministratorIdempotencyClaim> {
  if (!tx.idempotency) throw new TenantError('CONFLICT');
  const scope = command.scope.type === 'PLATFORM' ? 'PLATFORM' : command.scope.tenantId;
  const key = { subjectId: actor.subjectId, scope, operation: 'administrator.grant', key: input.key };
  const claim = await tx.idempotency.claimIdempotency(key, input.inputHash);
  if (claim.status === 'IN_PROGRESS') throw new TenantError('CONFLICT');
  return claim.status === 'COMPLETE' ? claim : { status: 'CLAIMED', key, inputHash: input.inputHash, ownerToken: claim.ownerToken };
}

function snapshotGrantAdministratorOptions(options: GrantAdministratorRequestOptions | undefined): GrantAdministratorRequestOptions | undefined {
  if (options === undefined) return undefined;
  try {
    const input = administratorDataRecord(options, ['requestId', 'idempotency'], []);
    if (input.requestId !== undefined && !validAdministratorId(input.requestId)) throw new Error();
    let idempotency: GrantAdministratorRequestOptions['idempotency'];
    if (input.idempotency !== undefined) {
      const raw = administratorDataRecord(input.idempotency, ['key', 'inputHash'], ['key', 'inputHash']);
      if (!validAdministratorId(raw.key) || raw.key.length > 200 || typeof raw.inputHash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.inputHash)) throw new Error();
      idempotency = Object.freeze({ key: raw.key, inputHash: raw.inputHash });
    }
    return Object.freeze({ ...(input.requestId === undefined ? {} : { requestId: input.requestId as string }),
      ...(idempotency === undefined ? {} : { idempotency }) });
  } catch { throw new TenantError('INVALID_INPUT'); }
}

function administratorDataRecord(value: unknown, allowed: readonly string[], required: readonly string[]): Record<string, unknown> {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new Error();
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

function readAdministratorResult(value: string, command: GrantAdministratorCommand): AdministratorGrant {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const grant = parsed as Partial<AdministratorGrant>;
    const scope = grant.scope;
    if (typeof grant.id !== 'string' || !grant.id || grant.subjectId !== command.subjectId || !scope || scope.type !== command.scope.type
      || (scope.type === 'SUBTREE' && command.scope.type === 'SUBTREE' && scope.tenantId !== command.scope.tenantId)
      || !Array.isArray(grant.actions) || grant.actions.length !== command.actions.length || !grant.actions.every((action, index) => action === command.actions[index])
      || grant.isOwner !== command.isOwner || grant.state !== 'ACTIVE' || !Number.isSafeInteger(grant.version) || Number(grant.version) < 1) throw new Error();
    return Object.freeze({ ...grant, actions: Object.freeze([...grant.actions]) }) as AdministratorGrant;
  } catch { throw new TenantError('CONFLICT'); }
}
