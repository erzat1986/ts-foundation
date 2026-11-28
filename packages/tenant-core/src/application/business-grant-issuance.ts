import type { AccessGrant, GrantAuthority } from '../model/access-grant.js';
import { TenantError } from '../model/error.js';
import type { TenantContext } from '../model/identity.js';
import type { Clock, GrantAuthorityPolicy, TransactionScope, UnitOfWork } from '../ports/index.js';
import { assertGrantAuthority } from '../policies/authorization.js';
import { managementEvent } from './management-event.js';

export interface IssueBusinessGrantCommand {
  readonly subjectId: string;
  readonly targetTenantId: string;
  readonly resource: string;
  readonly actions: readonly string[];
  readonly includeDescendants?: boolean;
  readonly expiresAt?: string;
}

export interface IssueBusinessGrantRequestOptions {
  readonly requestId?: string;
  readonly idempotency?: { readonly key: string; readonly inputHash: string };
}

const grantExpiryPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Canonical UTC representation for grant expiry replay and idempotency hashing; retains sub-millisecond precision. */
export function canonicalizeGrantExpiry(value: string): string {
  const match = grantExpiryPattern.exec(value);
  if (!match) return value;
  const localSecond = match[1]!;
  const localEpoch = Date.parse(`${localSecond}Z`);
  if (!Number.isFinite(localEpoch) || new Date(localEpoch).toISOString().slice(0, 19) !== localSecond) return value;
  const instant = Date.parse(`${localSecond}${match[3]}`);
  if (!Number.isFinite(instant)) return value;
  const utcSecond = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d{3}Z$/.exec(new Date(instant).toISOString())?.[1];
  if (!utcSecond) return value;
  const fraction = (match[2] ?? '').slice(1).replace(/0+$/, '');
  return `${utcSecond}${fraction ? `.${fraction}` : ''}Z`;
}

export class BusinessGrantIssuanceService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string,
    private readonly clock: Clock, private readonly policy: GrantAuthorityPolicy) {}

  async issueGrant(actor: TenantContext, command: IssueBusinessGrantCommand, options?: IssueBusinessGrantRequestOptions): Promise<AccessGrant> {
    const actorSnapshot = snapshotActor(actor);
    const commandSnapshot = snapshotIssueGrantCommand(command);
    const optionsSnapshot = snapshotIssueGrantOptions(options);
    validateGrantRequestOptions(optionsSnapshot);

    return this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actorSnapshot);
      const now = this.clock.now();
      const authority = await this.policy.grantAuthority(actorSnapshot, {
        targetTenantId: commandSnapshot.targetTenantId, resource: commandSnapshot.resource, actions: commandSnapshot.actions,
      });
      const idempotency = optionsSnapshot?.idempotency
        ? await claimGrantIdempotency(tx, actorSnapshot, commandSnapshot.targetTenantId, optionsSnapshot.idempotency)
        : null;
      if (idempotency?.status === 'COMPLETE') {
        const grant = readGrantResult(idempotency.resultRef, commandSnapshot);
        assertCurrentGrantRequestAuthority(actorSnapshot.subjectId, grant, authority, now);
        return grant;
      }
      const grant: AccessGrant = {
        id: this.nextId(), subjectId: commandSnapshot.subjectId, targetTenantId: commandSnapshot.targetTenantId,
        resource: commandSnapshot.resource, actions: [...commandSnapshot.actions], includeDescendants: commandSnapshot.includeDescendants ?? false,
        validFrom: now, expiresAt: commandSnapshot.expiresAt ?? authority.maxExpiresAt, state: 'ACTIVE', version: 1,
      };
      assertGrantAuthority(actorSnapshot.subjectId, grant, authority, Date.parse(now));
      await tx.businessGrants.insertAccessGrant(grant, actorSnapshot.subjectId);
      await managementEvent(tx, this.nextId, this.clock, actorSnapshot.subjectId, `grant:${grant.id}`, grant.version, 'business-grant.issue', optionsSnapshot?.requestId);
      if (idempotency?.status === 'CLAIMED') {
        await tx.idempotency!.completeIdempotency(idempotency.key, idempotency.inputHash, idempotency.ownerToken, JSON.stringify(grant));
      }
      return grant;
    });
  }
}

function snapshotActor(actor: TenantContext): TenantContext {
  if (!actor || typeof actor !== 'object') throw new TenantError('INVALID_INPUT');
  return Object.freeze({ subjectId: actor.subjectId, sessionRef: actor.sessionRef, identityVersion: actor.identityVersion,
    verifiedAt: actor.verifiedAt, selectedTenantId: actor.selectedTenantId });
}

function snapshotIssueGrantCommand(command: IssueBusinessGrantCommand): IssueBusinessGrantCommand {
  if (!command || typeof command !== 'object' || !Array.isArray(command.actions)) throw new TenantError('INVALID_INPUT');
  const snapshot: IssueBusinessGrantCommand = Object.freeze({ subjectId: command.subjectId, targetTenantId: command.targetTenantId,
    resource: command.resource, actions: Object.freeze([...command.actions]),
    ...(command.includeDescendants === undefined ? {} : { includeDescendants: command.includeDescendants }),
    ...(command.expiresAt === undefined ? {} : { expiresAt: command.expiresAt }) });
  if (typeof snapshot.subjectId !== 'string' || !snapshot.subjectId || snapshot.subjectId.length > 128 || snapshot.subjectId.trim() !== snapshot.subjectId ||
      typeof snapshot.targetTenantId !== 'string' || !snapshot.targetTenantId || snapshot.targetTenantId.length > 128 || snapshot.targetTenantId.trim() !== snapshot.targetTenantId ||
      typeof snapshot.resource !== 'string' || !snapshot.resource || !snapshot.actions.every(action => typeof action === 'string') ||
      (snapshot.includeDescendants !== undefined && typeof snapshot.includeDescendants !== 'boolean') ||
      (snapshot.expiresAt !== undefined && typeof snapshot.expiresAt !== 'string')) throw new TenantError('INVALID_INPUT');
  return snapshot;
}

function snapshotIssueGrantOptions(options: IssueBusinessGrantRequestOptions | undefined): IssueBusinessGrantRequestOptions | undefined {
  if (options === undefined) return undefined;
  if (!options || typeof options !== 'object') throw new TenantError('INVALID_INPUT');
  const idempotency = options.idempotency === undefined ? undefined : Object.freeze({
    key: options.idempotency.key, inputHash: options.idempotency.inputHash,
  });
  return Object.freeze({ ...(options.requestId === undefined ? {} : { requestId: options.requestId }), ...(idempotency ? { idempotency } : {}) });
}

type GrantIdempotencyClaim =
  | { readonly status: 'CLAIMED'; readonly key: { readonly subjectId: string; readonly scope: string; readonly operation: string; readonly key: string }; readonly inputHash: string; readonly ownerToken: string }
  | { readonly status: 'COMPLETE'; readonly resultRef: string };

async function claimGrantIdempotency(tx: TransactionScope, actor: TenantContext, tenantId: string,
  input: NonNullable<IssueBusinessGrantRequestOptions['idempotency']>): Promise<GrantIdempotencyClaim> {
  if (!tx.idempotency) throw new TenantError('CONFLICT');
  const key = { subjectId: actor.subjectId, scope: tenantId, operation: 'grant.issue', key: input.key };
  const claim = await tx.idempotency.claimIdempotency(key, input.inputHash);
  if (claim.status === 'IN_PROGRESS') throw new TenantError('CONFLICT');
  return claim.status === 'COMPLETE' ? claim : { status: 'CLAIMED', key, inputHash: input.inputHash, ownerToken: claim.ownerToken };
}

function validateGrantRequestOptions(options: IssueBusinessGrantRequestOptions | undefined): void {
  if (!options) return;
  if (options.requestId !== undefined && (typeof options.requestId !== 'string' || !options.requestId || options.requestId.trim() !== options.requestId || options.requestId.length > 200)) throw new TenantError('INVALID_INPUT');
  if (options.idempotency && (typeof options.idempotency.key !== 'string' || !options.idempotency.key || options.idempotency.key.trim() !== options.idempotency.key
    || options.idempotency.key.length > 200 || !/^[a-f0-9]{64}$/.test(options.idempotency.inputHash))) throw new TenantError('INVALID_INPUT');
}

function assertCurrentGrantRequestAuthority(actorId: string, grant: AccessGrant, authority: GrantAuthority, now: string): void {
  const nowMs = Date.parse(now);
  const maxMs = Date.parse(authority.maxExpiresAt);
  const validFromMs = Date.parse(grant.validFrom);
  const expiresAtMs = Date.parse(grant.expiresAt);
  const allowedActions = Object.hasOwn(authority.resourceActions, grant.resource) ? authority.resourceActions[grant.resource] : undefined;
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxMs) || !Number.isFinite(validFromMs) || !Number.isFinite(expiresAtMs)
      || validFromMs > nowMs || expiresAtMs <= nowMs || expiresAtMs > maxMs ||
      !authority.allowedTargets.includes(grant.targetTenantId) || (grant.includeDescendants && !authority.includeDescendants) ||
      (grant.subjectId === actorId && !authority.allowSelfGrant) || !allowedActions ||
      grant.actions.some(action => !allowedActions.includes(action))) throw new TenantError('FORBIDDEN');
}

function readGrantResult(value: string, command: IssueBusinessGrantCommand): AccessGrant {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const grant = parsed as Partial<AccessGrant>;
    const expiryMatches = command.expiresAt === undefined || (typeof grant.expiresAt === 'string' &&
      canonicalizeGrantExpiry(grant.expiresAt) === canonicalizeGrantExpiry(command.expiresAt));
    if (typeof grant.id !== 'string' || !grant.id || grant.subjectId !== command.subjectId || grant.targetTenantId !== command.targetTenantId ||
      grant.resource !== command.resource || !Array.isArray(grant.actions) || grant.actions.length !== command.actions.length ||
      !grant.actions.every((action, index) => action === command.actions[index]) || grant.includeDescendants !== (command.includeDescendants ?? false) ||
      !expiryMatches || typeof grant.validFrom !== 'string' || typeof grant.expiresAt !== 'string' || grant.state !== 'ACTIVE' ||
      !Number.isSafeInteger(grant.version) || Number(grant.version) < 1) throw new Error();
    return Object.freeze({ ...grant, actions: Object.freeze([...grant.actions]) }) as AccessGrant;
  } catch { throw new TenantError('CONFLICT'); }
}
