import { TenantError } from '../model/error.js';
import { snapshotActorContext } from './actor-context.js';
import type { TenantContext } from '../model/identity.js';
import type { EffectiveThirdMappingPage, ResolvedThirdMapping, ThirdPartyTenantMapping, ThirdPartyTenantMappingPage } from '../model/third-mapping.js';
import type { OpaqueSecretRef, SecretOwner } from '../model/secret-intent.js';
import type { Clock, RequestIdempotencyKey, ThirdMappingUnitOfWork } from '../ports/index.js';
import { MAX_THIRD_MAPPING_LINEAGE, resolveThirdMappingEffective, resolveThirdMappingExact } from '../policies/third-mapping.js';

export interface RegisterThirdMappingCommand {
  readonly tenantId: string; readonly systemCode: string; readonly externalTenantId: string;
  readonly systemName?: string | null; readonly parameterName?: string | null;
  readonly externalTenantCode?: string | null; readonly externalTenantName?: string | null; readonly description?: string | null;
}
export interface UpdateThirdMappingCommand extends Omit<RegisterThirdMappingCommand, 'tenantId' | 'systemCode' | 'externalTenantId'> {
  readonly tenantId: string; readonly systemCode: string; readonly externalTenantId?: string; readonly expectedVersion: number;
}
export interface DisableThirdMappingCommand { readonly tenantId: string; readonly systemCode: string; readonly expectedVersion: number; }

const fields = ['tenantId', 'systemCode', 'systemName', 'parameterName', 'externalTenantId', 'externalTenantCode', 'externalTenantName', 'description'] as const;
type ValidatedThirdMappingInput = {
  readonly tenantId: string; readonly systemCode: string; readonly externalTenantId?: string;
  readonly systemName?: string | null; readonly parameterName?: string | null; readonly externalTenantCode?: string | null;
  readonly externalTenantName?: string | null; readonly description?: string | null;
};

export interface ThirdMappingRequestOptions {
  readonly requestId?: string;
  readonly idempotency?: { readonly key: string; readonly inputHash: string };
}

/** 只管理非秘密映射元数据；秘密值及引用由后续 SecretStore 能力独立管理。 */
export class ThirdMappingService {
  constructor(private readonly uow: ThirdMappingUnitOfWork, private readonly nextId: () => string, private readonly clock: Clock) {}

  async register(actor: TenantContext, command: RegisterThirdMappingCommand, options?: ThirdMappingRequestOptions): Promise<ThirdPartyTenantMapping> {
    actor = snapshotActorContext(actor);
    const input = validateCommand(actor, command, false);
    validateRequestOptions(options);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, input.tenantId, 'third-mapping:manage');
      const claim = await claimCreate(tx, actor, input.tenantId, options);
      const replay = await replayCreate(tx, claim, input.tenantId);
      if (replay) return replay;
      if (await tx.thirdMappings.getByTenantAndSystemCode(input.tenantId, input.systemCode)) throw new TenantError('INVALID_TREE');
      const mapping: ThirdPartyTenantMapping = { id: requireId(this.nextId()), ...input,
        externalTenantId: requireExternalTenantId(input.externalTenantId), secretConfigured: false, state: 'ACTIVE', version: 1 };
      await tx.thirdMappings.insert(mapping);
      await emit(tx, this.nextId, this.clock, actor, mapping, 'third-mapping.create', options?.requestId);
      await completeCreate(tx, claim, mapping.id);
      return mapping;
    });
  }

  async registerWithSecretRef(actor: TenantContext, command: RegisterThirdMappingCommand, secretRef: OpaqueSecretRef,
    options?: ThirdMappingRequestOptions): Promise<ThirdPartyTenantMapping> {
    actor = snapshotActorContext(actor);
    const input = validateCommand(actor, command, false);
    validateRequestOptions(options);
    const reference = validateSecretRef(secretRef);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, input.tenantId, 'third-mapping:manage');
      const claim = await claimCreate(tx, actor, input.tenantId, options);
      const replay = await replayCreate(tx, claim, input.tenantId);
      if (replay) return replay;
      if (await tx.thirdMappings.getByTenantAndSystemCode(input.tenantId, input.systemCode)) throw new TenantError('INVALID_TREE');
      const mapping: ThirdPartyTenantMapping = { id: requireId(this.nextId()), ...input,
        externalTenantId: requireExternalTenantId(input.externalTenantId), secretConfigured: false, state: 'ACTIVE', version: 1 };
      await tx.thirdMappings.insert(mapping);
      if (!tx.secretBindings) throw new TenantError('CONFLICT');
      const owner: SecretOwner = { kind: 'THIRD_PARTY_MAPPING', id: mapping.id, slot: 'runtime' };
      const ownerVersion = await tx.secretBindings.getOwnerVersion(owner);
      const version = await tx.secretBindings.set(owner, reference, ownerVersion);
      const persisted: ThirdPartyTenantMapping = { ...mapping, version, secretConfigured: true };
      await emit(tx, this.nextId, this.clock, actor, persisted, 'third-mapping.create', options?.requestId);
      await completeCreate(tx, claim, persisted.id);
      return persisted;
    });
  }

  async update(actor: TenantContext, command: UpdateThirdMappingCommand, options?: ThirdMappingRequestOptions): Promise<ThirdPartyTenantMapping> {
    actor = snapshotActorContext(actor);
    const input = validateCommand(actor, command, true);
    validateRequestOptions(options);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, input.tenantId, 'third-mapping:manage');
      const current = await tx.thirdMappings.getByTenantAndSystemCode(input.tenantId, input.systemCode);
      if (!current || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== command.expectedVersion) throw new TenantError('VERSION_CONFLICT');
      const mapping: ThirdPartyTenantMapping = { ...current, ...input, id: current.id, state: 'ACTIVE', version: current.version + 1 };
      await tx.thirdMappings.updateVersioned(mapping, current.version);
      await emit(tx, this.nextId, this.clock, actor, mapping, 'third-mapping.update', options?.requestId);
      return mapping;
    });
  }

  async updateById(actor: TenantContext, tenantId: string, mappingId: string,
    patch: Partial<Omit<RegisterThirdMappingCommand, 'tenantId'>> & { readonly secretRef?: OpaqueSecretRef }, expectedVersion: number,
    options?: ThirdMappingRequestOptions): Promise<ThirdPartyTenantMapping> {
    actor = snapshotActorContext(actor);
    validateIdentity(actor); validateId(tenantId); validateId(mappingId); validateVersion(expectedVersion); validateRequestOptions(options);
    const allowedPatchKeys = [...fields.filter(key => key !== 'tenantId'), 'secretRef'];
    assertExactPatchKeys(patch, allowedPatchKeys);
    const secretRef = patch.secretRef === undefined ? undefined : validateSecretRef(patch.secretRef);
    const metadata = { ...patch } as Record<string, unknown>;
    delete metadata.secretRef;
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, tenantId, 'third-mapping:manage');
      if (!tx.thirdMappings.getById) throw new TenantError('CONFLICT');
      const current = await tx.thirdMappings.getById(mappingId);
      if (!current || current.tenantId !== tenantId || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
    const base = {
        tenantId, systemCode:current.systemCode, systemName:current.systemName, parameterName:current.parameterName,
        externalTenantId:current.externalTenantId, externalTenantCode:current.externalTenantCode,
        externalTenantName:current.externalTenantName, description:current.description, ...metadata, expectedVersion,
    } as RegisterThirdMappingCommand & { expectedVersion: number };
      const input = validateCommand(actor, base, true);
      if (secretRef !== undefined) {
        if (!tx.secretBindings || !tx.thirdMappings.updateVersionedAfterSecretBinding) throw new TenantError('CONFLICT');
        const owner: SecretOwner = { kind: 'THIRD_PARTY_MAPPING', id: current.id, slot: 'runtime' };
        const ownerVersion = await tx.secretBindings.getOwnerVersion(owner);
        if (ownerVersion !== current.version) throw new TenantError('VERSION_CONFLICT');
        const nextVersion = await tx.secretBindings.set(owner, secretRef, ownerVersion);
        const updated: ThirdPartyTenantMapping = { ...current, ...input, id: current.id, state: 'ACTIVE', version: nextVersion, secretConfigured: true };
        await tx.thirdMappings.updateVersionedAfterSecretBinding(updated, nextVersion, current.systemCode);
        await emit(tx, this.nextId, this.clock, actor, updated, 'third-mapping.update', options?.requestId);
        return updated;
      }
      const updated: ThirdPartyTenantMapping = { ...current, ...input, id: current.id, state: 'ACTIVE', version: current.version + 1 };
      await tx.thirdMappings.updateVersioned(updated, current.version, current.systemCode);
      await emit(tx, this.nextId, this.clock, actor, updated, 'third-mapping.update', options?.requestId);
      return updated;
    });
  }

  async disable(actor: TenantContext, command: DisableThirdMappingCommand, options?: ThirdMappingRequestOptions): Promise<ThirdPartyTenantMapping> {
    actor = snapshotActorContext(actor);
    validateIdentity(actor);
    validateRequestOptions(options);
    assertExactKeys(command, ['tenantId', 'systemCode', 'expectedVersion']);
    const { tenantId, systemCode, expectedVersion } = command;
    validateId(tenantId); validateId(systemCode); validateVersion(expectedVersion);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, tenantId, 'third-mapping:manage');
      const current = await tx.thirdMappings.getByTenantAndSystemCode(tenantId, systemCode);
      if (!current || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
      const mapping = await tx.thirdMappings.disableVersioned(tenantId, systemCode, expectedVersion);
      await emit(tx, this.nextId, this.clock, actor, mapping, 'third-mapping.disable', options?.requestId);
      return mapping;
    });
  }

  async disableById(actor: TenantContext, tenantId: string, mappingId: string, expectedVersion: number,
    options?: ThirdMappingRequestOptions): Promise<ThirdPartyTenantMapping> {
    actor = snapshotActorContext(actor);
    validateIdentity(actor); validateId(tenantId); validateId(mappingId); validateVersion(expectedVersion); validateRequestOptions(options);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, tenantId, 'third-mapping:manage');
      if (!tx.thirdMappings.getById) throw new TenantError('CONFLICT');
      const current = await tx.thirdMappings.getById(mappingId);
      if (!current || current.tenantId !== tenantId || current.state !== 'ACTIVE') throw new TenantError('NOT_FOUND');
      if (current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
      const mapping = await tx.thirdMappings.disableVersioned(tenantId, current.systemCode, expectedVersion);
      await emit(tx, this.nextId, this.clock, actor, mapping, 'third-mapping.disable', options?.requestId);
      return mapping;
    });
  }

  async getExact(actor: TenantContext, tenantId: string, systemCode: string): Promise<ResolvedThirdMapping | null> {
    actor = snapshotActorContext(actor);
    validateIdentity(actor); validateId(tenantId); validateId(systemCode);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, tenantId, 'third-mapping:read');
      const candidate = await tx.thirdMappings.getByTenantAndSystemCode(tenantId, systemCode);
      if (candidate?.state === 'INACTIVE') return null;
      return resolveThirdMappingExact({ tenantId, systemCode, candidates: candidate ? [candidate] : [] });
    });
  }

  async list(actor: TenantContext, tenantId: string): Promise<readonly ThirdPartyTenantMapping[]> {
    actor = snapshotActorContext(actor);
    validateIdentity(actor); validateId(tenantId);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, tenantId, 'third-mapping:read');
      return [...await tx.thirdMappings.listByTenant(tenantId)]
        .sort((a, b) => compareText(a.systemCode, b.systemCode) || compareText(a.id, b.id));
    });
  }

  async listPage(actor: TenantContext, tenantId: string, limit = 20, cursor?: string): Promise<ThirdPartyTenantMappingPage> {
    actor = snapshotActorContext(actor);
    validateIdentity(actor);
    validateId(tenantId);
    validatePageLimit(limit);
    const afterSystemCode = cursor === undefined ? undefined : decodePageCursor(cursor, tenantId);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, tenantId, 'third-mapping:read');
      const rows = await tx.thirdMappings.listByTenantPage(tenantId, limit + 1, afterSystemCode);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return Object.freeze({
        items: Object.freeze(items),
        nextCursor: hasMore && last ? encodePageCursor(tenantId, last.systemCode) : null,
      });
    });
  }

  async resolveEffective(actor: TenantContext, targetTenantId: string, systemCode: string): Promise<ResolvedThirdMapping | null> {
    actor = snapshotActorContext(actor);
    validateIdentity(actor); validateId(targetTenantId); validateId(systemCode);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, targetTenantId, 'third-mapping:read');
      const lineage = await readValidatedLineage(tx, targetTenantId);
      const candidates = await tx.thirdMappings.listByTenantIds(lineage, systemCode);
      return resolveThirdMappingEffective({ tenantId: targetTenantId, systemCode, tenantLineage: lineage, candidates });
    });
  }

  async listEffectivePage(actor: TenantContext, targetTenantId: string, limit = 20, cursor?: string): Promise<EffectiveThirdMappingPage> {
    actor = snapshotActorContext(actor);
    validateIdentity(actor); validateId(targetTenantId); validatePageLimit(limit);
    const afterSystemCode = cursor === undefined ? undefined : decodePageCursor(cursor, targetTenantId);
    return this.uow.transaction(async tx => {
      await tx.management.checkManagement(actor, targetTenantId, 'third-mapping:read');
      const tenantLineage = await readValidatedLineage(tx, targetTenantId);
      if (!tx.thirdMappings.listEffectivePageCandidates) throw new TenantError('CONFLICT');
      const page = await tx.thirdMappings.listEffectivePageCandidates(tenantLineage, limit + 1, afterSystemCode);
      const hasMore = page.systemCodes.length > limit;
      const systemCodes = page.systemCodes.slice(0, limit);
      const items = systemCodes.flatMap(systemCode => {
        const resolved = resolveThirdMappingEffective({ tenantId: targetTenantId, systemCode, tenantLineage,
          candidates: page.candidates.filter(candidate => candidate.systemCode === systemCode) });
        return resolved ? [resolved] : [];
      });
      const last = systemCodes.at(-1);
      return Object.freeze({
        items: Object.freeze(items),
        nextCursor: hasMore && last ? encodePageCursor(targetTenantId, last) : null,
      });
    });
  }
}

async function readValidatedLineage(tx: Parameters<Parameters<ThirdMappingUnitOfWork['transaction']>[0]>[0], targetTenantId: string): Promise<readonly string[]> {
  const target = await tx.tenants.get(targetTenantId);
  if (!target) throw new TenantError('NOT_FOUND');
  const ancestors = await tx.tenants.listAncestors(targetTenantId, MAX_THIRD_MAPPING_LINEAGE);
  if (ancestors.length >= MAX_THIRD_MAPPING_LINEAGE) throw new TenantError('MAX_DEPTH');
  let expectedParent = target.parentId;
  const lineage = [target.id];
  for (const ancestor of ancestors) {
    if (!ancestor || ancestor.id !== expectedParent || lineage.includes(ancestor.id)) throw new TenantError('INVALID_TREE');
    lineage.push(ancestor.id);
    expectedParent = ancestor.parentId;
  }
  if (expectedParent !== null) throw new TenantError('INVALID_TREE');
  return lineage;
}

function compareText(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  while (true) {
    const aChar = left.next();
    const bChar = right.next();
    if (aChar.done || bChar.done) return aChar.done ? (bChar.done ? 0 : -1) : 1;
    const aCodePoint = aChar.value.codePointAt(0)!;
    const bCodePoint = bChar.value.codePointAt(0)!;
    if (aCodePoint !== bCodePoint) return aCodePoint < bCodePoint ? -1 : 1;
  }
}

function validatePageLimit(limit: unknown): asserts limit is number {
  if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 100) throw new TenantError('INVALID_INPUT');
}

function encodePageCursor(tenantId: string, systemCode: string): string {
  return encodeURIComponent(JSON.stringify({ version: 1, tenantId, systemCode }));
}

function decodePageCursor(cursor: string, tenantId: string): string {
  if (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 1_024) throw new TenantError('INVALID_INPUT');
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).length !== 3 || value.version !== 1 || value.tenantId !== tenantId) throw new Error();
    validateId(value.tenantId);
    validateId(value.systemCode);
    return value.systemCode;
  } catch {
    throw new TenantError('INVALID_INPUT');
  }
}

function validateCommand(actor: TenantContext, command: RegisterThirdMappingCommand | UpdateThirdMappingCommand, update: boolean): ValidatedThirdMappingInput {
  validateIdentity(actor);
  assertExactKeys(command, update ? [...fields, 'expectedVersion'] : fields);
  validateId(command.tenantId); validateId(command.systemCode);
  if (update) validateVersion((command as UpdateThirdMappingCommand).expectedVersion);
  const optional = {} as Record<string, string | null | undefined>;
  for (const key of fields.slice(2)) {
    const value = command[key];
    if (key === 'externalTenantId' && (value === null || value !== undefined && (typeof value !== 'string' || !value.trim() || value.trim() !== value) || !update && typeof value !== 'string')) throw new TenantError('INVALID_INPUT');
    if (value !== undefined && value !== null && (typeof value !== 'string' || key !== 'description' && value.length < 1 || value.length > (key === 'description' ? 2_000 : 500))) throw new TenantError('INVALID_INPUT');
    if (value !== undefined) optional[key] = value;
  }
  return { tenantId: command.tenantId, systemCode: command.systemCode, ...optional } as ValidatedThirdMappingInput;
}
function validateIdentity(actor: TenantContext): void {
  if (!actor || typeof actor.subjectId !== 'string' || !actor.subjectId.trim() || actor.subjectId.trim() !== actor.subjectId) throw new TenantError('INVALID_INPUT');
}
function validateId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > 128) throw new TenantError('INVALID_INPUT');
}
function validateVersion(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new TenantError('INVALID_INPUT');
}
function assertExactKeys(value: unknown, allowed: readonly string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TenantError('INVALID_INPUT');
  try {
    const keys = Reflect.ownKeys(value);
    if (keys.some((key): key is symbol => typeof key !== 'string') || keys.some(key => typeof key === 'string' && !allowed.includes(key))) throw new Error();
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) throw new Error();
    }
    for (const required of allowed.filter(key => key === 'tenantId' || key === 'systemCode' || key === 'expectedVersion')) {
      if (!keys.includes(required)) throw new Error();
    }
  } catch { throw new TenantError('INVALID_INPUT'); }
}
function validateRequestOptions(options: ThirdMappingRequestOptions | undefined): void {
  if (options?.requestId !== undefined && (typeof options.requestId !== 'string' || !options.requestId.trim() || options.requestId.trim() !== options.requestId || options.requestId.length > 200)) throw new TenantError('INVALID_INPUT');
  if (options?.idempotency !== undefined && (!options.idempotency || typeof options.idempotency.key !== 'string'
      || !options.idempotency.key.trim() || options.idempotency.key.trim() !== options.idempotency.key
      || options.idempotency.key.length > 200 || !/^[a-f0-9]{64}$/.test(options.idempotency.inputHash))) throw new TenantError('INVALID_INPUT');
}

type CreateClaim = { readonly key: RequestIdempotencyKey; readonly inputHash: string; readonly ownerToken: string };
async function claimCreate(
  tx: Parameters<Parameters<ThirdMappingUnitOfWork['transaction']>[0]>[0], actor: TenantContext,
  tenantId: string, options: ThirdMappingRequestOptions | undefined,
): Promise<CreateClaim | { readonly replayId: string } | undefined> {
  if (!options?.idempotency) return undefined;
  if (!tx.idempotency) throw new TenantError('CONFLICT');
  const key: RequestIdempotencyKey = { subjectId: actor.subjectId, scope: tenantId, operation: 'third-mapping.create', key: options.idempotency.key };
  const claim = await tx.idempotency.claimIdempotency(key, options.idempotency.inputHash);
  if (claim.status === 'IN_PROGRESS') throw new TenantError('CONFLICT');
  if (claim.status === 'COMPLETE') return { replayId: claim.resultRef };
  return { key, inputHash: options.idempotency.inputHash, ownerToken: claim.ownerToken };
}
async function replayCreate(
  tx: Parameters<Parameters<ThirdMappingUnitOfWork['transaction']>[0]>[0],
  claim: CreateClaim | { readonly replayId: string } | undefined, tenantId: string,
): Promise<ThirdPartyTenantMapping | undefined> {
  if (!claim || !('replayId' in claim)) return undefined;
  const mapping = await tx.thirdMappings.getById?.(claim.replayId);
  if (!mapping || mapping.tenantId !== tenantId) throw new TenantError('IDEMPOTENCY_CONFLICT');
  return mapping;
}
async function completeCreate(
  tx: Parameters<Parameters<ThirdMappingUnitOfWork['transaction']>[0]>[0],
  claim: CreateClaim | { readonly replayId: string } | undefined, mappingId: string,
): Promise<void> {
  if (claim && 'ownerToken' in claim) {
    if (!tx.idempotency) throw new TenantError('CONFLICT');
    await tx.idempotency.completeIdempotency(claim.key, claim.inputHash, claim.ownerToken, mappingId);
  }
}
function validateSecretRef(value: unknown): OpaqueSecretRef {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > 2_048) throw new TenantError('INVALID_INPUT');
  return value as OpaqueSecretRef;
}
function assertExactPatchKeys(value: unknown, allowed: readonly string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TenantError('INVALID_INPUT');
  try {
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== 'string' || !allowed.includes(key))) throw new Error();
    for (const key of keys) { const descriptor = Object.getOwnPropertyDescriptor(value, key); if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) throw new Error(); }
  } catch { throw new TenantError('INVALID_INPUT'); }
}
async function emit(tx: Parameters<Parameters<ThirdMappingUnitOfWork['transaction']>[0]>[0], nextId: () => string, clock: Clock, actor: TenantContext, mapping: ThirdPartyTenantMapping, action: string, requestId?: string): Promise<void> {
  const eventId = requireId(nextId()); const occurredAt = clock.now(); const aggregateId = `third-mapping:${mapping.tenantId}:${mapping.systemCode}`;
  await tx.appendAudit({ eventId, aggregateId, aggregateVersion: mapping.version, actorId: actor.subjectId, action, requestId: requestId ?? eventId, occurredAt });
  await tx.appendOutbox({ eventId, aggregateId, aggregateVersion: mapping.version, type: action, payload: { mappingId: mapping.id, tenantId: mapping.tenantId, systemCode: mapping.systemCode }, occurredAt });
}
function requireId(value: string): string { validateId(value); return value; }
function requireExternalTenantId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > 500) throw new TenantError('INVALID_INPUT');
  return value;
}
