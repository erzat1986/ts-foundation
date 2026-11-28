import type { VerifiedIdentity, TenantContext } from '../model/identity.js';
import { snapshotActorContext } from './actor-context.js';
import type { Membership } from '../model/administration.js';
import type { Clock, SecurityChangeCoordinator, TransactionScope, UnitOfWork } from '../ports/index.js';
import type { MembershipPatchSnapshot, MembershipSecurityTarget, SecurityChangeResult } from '../model/security-change.js';
import { TenantError } from '../model/error.js';
import { managementEvent } from './management-event.js';
import { snapshotVerifiedIdentity } from './verified-identity.js';

export interface AddMemberRequestOptions {
  readonly requestId?: string;
  readonly idempotency?: { readonly key: string; readonly inputHash: string };
}

export interface MembershipPage {
  readonly items: readonly Membership[];
  readonly nextCursor: string | null;
}

export interface RemoveMemberRequestOptions {
  readonly expectedVersion?: number;
  readonly requestId?: string;
}
export interface PatchMemberCommand {
  readonly expectedVersion: number;
  readonly subjectId?: string;
  readonly state?: 'ACTIVE' | 'INACTIVE';
  readonly requestId?: string;
}

export class MembershipService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string, private readonly clock: Clock, private readonly securityChanges: SecurityChangeCoordinator) {}
  async addMember(actor: TenantContext, tenantId: string, subjectId: string, options?: AddMemberRequestOptions): Promise<Membership> {
    const actorSnapshot = snapshotActor(actor);
    const requestOptions = snapshotAddMemberOptions(options);
    validateAddMemberOptions(requestOptions);
    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actorSnapshot);
      await tx.management.checkManagement(actorSnapshot, tenantId, 'member:manage');
      const idempotency = requestOptions?.idempotency ? await claimMemberIdempotency(tx, actorSnapshot, tenantId, requestOptions.idempotency) : null;
      if (idempotency?.status === 'COMPLETE') return readMemberResult(idempotency.resultRef, tenantId, subjectId);
      await tx.identities.assertMembershipNotPending(tenantId, subjectId);
      const member = await tx.identities.addMember(tenantId, subjectId);
      await managementEvent(tx, this.nextId, this.clock, actorSnapshot.subjectId, `membership:${tenantId}:${subjectId}`, member.version, 'member.add', requestOptions?.requestId);
      if (idempotency?.status === 'CLAIMED') {
        await tx.idempotency!.completeIdempotency(idempotency.key, idempotency.inputHash, idempotency.ownerToken, JSON.stringify(member));
      }
      return member;
    });
  }
  async listTenantMembers(actor: TenantContext, tenantId: string, limit = 20, cursor?: string): Promise<MembershipPage> {
    actor = snapshotActorContext(actor);
    if (!actor || !actor.subjectId || !validMemberId(tenantId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TenantError('INVALID_INPUT');
    }
    const afterSubjectId = cursor === undefined ? undefined : decodeMemberCursor(cursor, tenantId);
    return this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actor);
      await tx.management.checkManagement(actor, tenantId, 'member:read');
      if (!await tx.tenants.get(tenantId)) throw new TenantError('NOT_FOUND');
      if (!tx.membershipQueries) throw new TenantError('CONFLICT');
      const rows = await tx.membershipQueries.listByTenantPage(tenantId, limit + 1, afterSubjectId);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return Object.freeze({
        items: Object.freeze(items),
        nextCursor: rows.length > limit && last ? encodeMemberCursor(tenantId, last.subjectId) : null,
      });
    });
  }
  async removeMember(actor: TenantContext, tenantId: string, subjectId: string, options: RemoveMemberRequestOptions = {}): Promise<SecurityChangeResult<Membership>> {
    actor = snapshotActorContext(actor);
    if (!options || typeof options !== 'object' || Array.isArray(options) || !validMemberId(tenantId) || !validMemberId(subjectId)) {
      throw new TenantError('INVALID_INPUT');
    }
    const { expectedVersion, requestId } = options;
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) ||
      requestId !== undefined && (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 200 || requestId.trim() !== requestId)) throw new TenantError('INVALID_INPUT');
    const member = await this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actor);
      await tx.management.checkManagement(actor, tenantId, 'member:manage');
      const current = tx.identities.getMembership
        ? await tx.identities.getMembership(tenantId,subjectId)
        : (await tx.identities.listMemberships(subjectId)).find(row => row.tenantId === tenantId);
      if (current && expectedVersion !== undefined && current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
      if (current?.state !== 'ACTIVE') return null;
      return current;
    });
    if (!member) throw new TenantError('NOT_FOUND');
    const target: MembershipSecurityTarget = { kind: 'MEMBERSHIP', targetId: tenantId, subjectId, expectedVersion: member.version,
      ...(requestId ? { requestId } : {}) };
    return this.securityChanges.run<MembershipSecurityTarget, Membership>(actor, target,
      (tx, intent) => this.authorizeRemoval(tx, actor, intent),
      async (tx, intent) => {
        const removed = await tx.identities.removeMember(intent.targetId, intent.subjectId, intent.expectedVersion);
        await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `membership:${intent.targetId}:${intent.subjectId}`, removed.version, 'member.remove', intent.requestId);
        return removed;
      });
  }
  async patchMember(actor: TenantContext, tenantId: string, sourceSubjectId: string, command: PatchMemberCommand): Promise<SecurityChangeResult<Membership>> {
    actor = snapshotActorContext(actor);
    const input = snapshotPatchMemberCommand(command);
    validatePatchMember(tenantId,sourceSubjectId,input);
    const prepared = await this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actor);
      await tx.management.checkManagement(actor,tenantId,'member:manage');
      if (!tx.identities.getMembership) throw new TenantError('CONFLICT');
      const current = await tx.identities.getMembership(tenantId,sourceSubjectId);
      if (!current) throw new TenantError('NOT_FOUND');
      if (current.version !== input.expectedVersion) throw new TenantError('VERSION_CONFLICT');
      const destinationSubjectId = input.subjectId ?? sourceSubjectId;
      await tx.identities.getEnabledSubjectVersion(destinationSubjectId);
      const destination = destinationSubjectId === sourceSubjectId ? current
        : await tx.identities.getMembership(tenantId,destinationSubjectId);
      if (destinationSubjectId !== sourceSubjectId && destination?.state === 'ACTIVE') throw new TenantError('CONFLICT');
      return Object.freeze({ current, patch: Object.freeze({
        sourceState: current.state,
        destinationSubjectId,
        destinationExpectedVersion: destination?.version ?? 0,
        destinationState: destination?.state ?? null,
        requestedState: input.state === 'INACTIVE' ? 'REVOKED' as const : input.state === 'ACTIVE' ? 'ACTIVE' as const : current.state,
      }) });
    });
    const target: MembershipSecurityTarget = {
      kind:'MEMBERSHIP',targetId:tenantId,subjectId:sourceSubjectId,expectedVersion:input.expectedVersion,
      ...(input.requestId ? {requestId:input.requestId} : {}),intentOperation:'MEMBERSHIP_PATCH',patch:prepared.patch,
    };
    return this.securityChanges.run(actor,target,
      (tx,persisted) => this.authorizePatch(tx,actor,persisted),
      (tx,persisted) => this.mutatePatch(tx,actor,persisted));
  }
  async resumePatchMember(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<Membership>> {
    actor = snapshotActorContext(actor);
    return this.securityChanges.resume<MembershipSecurityTarget,Membership>(actor,intentId,'MEMBERSHIP',
      (tx,target) => this.authorizePatch(tx,actor,target),
      (tx,target) => this.mutatePatch(tx,actor,target));
  }
  async resumeRemoveMember(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<Membership>> {
    actor = snapshotActorContext(actor);
    return this.securityChanges.resume<MembershipSecurityTarget, Membership>(actor, intentId, 'MEMBERSHIP',
      (tx, intent) => this.authorizeRemoval(tx, actor, intent),
      async (tx, intent) => {
        const removed = await tx.identities.removeMember(intent.targetId, intent.subjectId, intent.expectedVersion);
        await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `membership:${intent.targetId}:${intent.subjectId}`, removed.version, 'member.remove', intent.requestId);
        return removed;
      });
  }
  private async authorizeRemoval(tx: TransactionScope, actor: TenantContext, target: MembershipSecurityTarget): Promise<void> {
    await tx.tenants.lockTree();
    await tx.identities.verifyIdentity(actor);
    await tx.management.checkManagement(actor, target.targetId, 'member:manage');
  }
  private async authorizePatch(tx: TransactionScope, actor: TenantContext, target: MembershipSecurityTarget): Promise<void> {
    const patch = requireMembershipPatch(target);
    await tx.tenants.lockTree();
    await tx.identities.verifyIdentity(actor);
    await tx.management.checkManagement(actor,target.targetId,'member:manage');
    if (!tx.identities.getMembership) throw new TenantError('CONFLICT');
    const source = await tx.identities.getMembership(target.targetId,target.subjectId);
    if (!source) throw new TenantError('NOT_FOUND');
    if (source.version !== target.expectedVersion || source.state !== patch.sourceState) throw new TenantError('VERSION_CONFLICT');
    await tx.identities.getEnabledSubjectVersion(patch.destinationSubjectId);
    const destination = patch.destinationSubjectId === target.subjectId ? source
      : await tx.identities.getMembership(target.targetId,patch.destinationSubjectId);
    if ((destination?.version ?? 0) !== patch.destinationExpectedVersion || (destination?.state ?? null) !== patch.destinationState ||
      destination?.state === 'ACTIVE' && patch.destinationSubjectId !== target.subjectId) throw new TenantError('VERSION_CONFLICT');
  }
  private async mutatePatch(tx: TransactionScope, actor: TenantContext, target: MembershipSecurityTarget): Promise<Membership> {
    const patch = requireMembershipPatch(target);
    const updated = await tx.identities.patchMember(target.targetId,target.subjectId,target.expectedVersion,
      patch.destinationSubjectId,patch.destinationExpectedVersion,patch.requestedState);
    await managementEvent(tx,this.nextId,this.clock,actor.subjectId,`membership:${target.targetId}:${target.subjectId}`,
      updated.version,'member.update',target.requestId);
    return updated;
  }
  async listOwnMemberships(identity: VerifiedIdentity): Promise<readonly Membership[]> {
    const identitySnapshot = snapshotVerifiedIdentity(identity);
    return this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(identitySnapshot);
      return tx.identities.listMemberships(identitySnapshot.subjectId);
    });
  }
}

function validatePatchMember(tenantId: string, sourceSubjectId: string, command: PatchMemberCommand): void {
  if (!validMemberId(tenantId) || !validMemberId(sourceSubjectId) || !command ||
    !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 1 ||
    command.subjectId === undefined && command.state === undefined ||
    command.subjectId !== undefined && !validMemberId(command.subjectId) ||
    command.state !== undefined && command.state !== 'ACTIVE' && command.state !== 'INACTIVE' ||
    command.requestId !== undefined && !validMemberId(command.requestId)) throw new TenantError('INVALID_INPUT');
}

function snapshotPatchMemberCommand(value: unknown): PatchMemberCommand {
  const input = memberDataRecord(value, ['expectedVersion', 'subjectId', 'state', 'requestId'], ['expectedVersion']);
  return Object.freeze({
    expectedVersion: input.expectedVersion as number,
    ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId as string }),
    ...(input.state === undefined ? {} : { state: input.state as 'ACTIVE' | 'INACTIVE' }),
    ...(input.requestId === undefined ? {} : { requestId: input.requestId as string }),
  });
}

function snapshotAddMemberOptions(value: unknown): AddMemberRequestOptions | undefined {
  if (value === undefined) return undefined;
  const input = memberDataRecord(value, ['requestId', 'idempotency'], []);
  let idempotency: AddMemberRequestOptions['idempotency'];
  if (input.idempotency !== undefined) {
    const nested = memberDataRecord(input.idempotency, ['key', 'inputHash'], ['key', 'inputHash']);
    idempotency = Object.freeze({ key: nested.key as string, inputHash: nested.inputHash as string });
  }
  return Object.freeze({
    ...(input.requestId === undefined ? {} : { requestId: input.requestId as string }),
    ...(idempotency === undefined ? {} : { idempotency }),
  });
}

function memberDataRecord(value: unknown, allowed: readonly string[], required: readonly string[]): Record<string, unknown> {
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

function requireMembershipPatch(target: MembershipSecurityTarget): MembershipPatchSnapshot {
  const patch = target.patch;
  if (target.intentOperation !== 'MEMBERSHIP_PATCH' || !patch || !validMemberId(patch.destinationSubjectId) ||
    patch.sourceState !== 'ACTIVE' && patch.sourceState !== 'REVOKED' ||
    !Number.isSafeInteger(patch.destinationExpectedVersion) || patch.destinationExpectedVersion < 0 ||
    patch.destinationState !== null && patch.destinationState !== 'ACTIVE' && patch.destinationState !== 'REVOKED' ||
    patch.requestedState !== 'ACTIVE' && patch.requestedState !== 'REVOKED') throw new TenantError('CONFLICT');
  return patch;
}

function validMemberId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

function encodeMemberCursor(tenantId: string, subjectId: string): string {
  return encodeURIComponent(JSON.stringify({ version: 1, tenantId, subjectId }));
}

function decodeMemberCursor(cursor: string, tenantId: string): string {
  if (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 1_024) throw new TenantError('INVALID_INPUT');
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).length !== 3 || value.version !== 1 || value.tenantId !== tenantId || !validMemberId(value.subjectId)) throw new Error();
    return value.subjectId;
  } catch {
    throw new TenantError('INVALID_INPUT');
  }
}

type MemberIdempotencyClaim =
  | { readonly status: 'CLAIMED'; readonly key: { readonly subjectId: string; readonly scope: string; readonly operation: string; readonly key: string }; readonly inputHash: string; readonly ownerToken: string }
  | { readonly status: 'COMPLETE'; readonly resultRef: string };

async function claimMemberIdempotency(tx: Parameters<Parameters<UnitOfWork['transaction']>[0]>[0], actor: TenantContext,
  tenantId: string, input: NonNullable<AddMemberRequestOptions['idempotency']>): Promise<MemberIdempotencyClaim> {
  if (!tx.idempotency) throw new TenantError('CONFLICT');
  const key = { subjectId: actor.subjectId, scope: tenantId, operation: 'member.add', key: input.key };
  const claim = await tx.idempotency.claimIdempotency(key, input.inputHash);
  if (claim.status === 'IN_PROGRESS') throw new TenantError('CONFLICT');
  return claim.status === 'COMPLETE' ? claim : { status: 'CLAIMED', key, inputHash: input.inputHash, ownerToken: claim.ownerToken };
}

function validateAddMemberOptions(options: AddMemberRequestOptions | undefined): void {
  if (!options) return;
  if (options.requestId !== undefined && (typeof options.requestId !== 'string' || !options.requestId || options.requestId.trim() !== options.requestId || options.requestId.length > 200)) throw new TenantError('INVALID_INPUT');
  if (options.idempotency && (typeof options.idempotency.key !== 'string' || !options.idempotency.key || options.idempotency.key.trim() !== options.idempotency.key
    || options.idempotency.key.length > 200 || !/^[a-f0-9]{64}$/.test(options.idempotency.inputHash))) throw new TenantError('INVALID_INPUT');
}

function readMemberResult(value: string, tenantId: string, subjectId: string): Membership {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const member = parsed as Partial<Membership>;
    if (member.tenantId !== tenantId || member.subjectId !== subjectId || member.state !== 'ACTIVE' && member.state !== 'REVOKED'
      || !Number.isSafeInteger(member.version) || Number(member.version) < 1) throw new Error();
    return Object.freeze({ tenantId, subjectId, state: member.state, version: member.version as number });
  } catch { throw new TenantError('CONFLICT'); }
}

function snapshotActor(actor: TenantContext): TenantContext {
  if (!actor || typeof actor !== 'object') throw new TenantError('INVALID_INPUT');
  return Object.freeze({ subjectId: actor.subjectId, sessionRef: actor.sessionRef,
    identityVersion: actor.identityVersion, verifiedAt: actor.verifiedAt,
    selectedTenantId: actor.selectedTenantId });
}
