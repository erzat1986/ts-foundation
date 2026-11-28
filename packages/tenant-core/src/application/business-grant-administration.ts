import type { AccessGrant } from '../model/access-grant.js';
import { snapshotActorContext } from './actor-context.js';
import type { AccessGrantPage } from '../model/access-grant.js';
import type { GrantSecurityTarget, SecurityChangeResult } from '../model/security-change.js';
import type { Clock, SecurityChangeCoordinator, TransactionScope, UnitOfWork } from '../ports/index.js';
import type { GrantAuthorityPolicy } from '../ports/index.js';
import type { TenantContext } from '../model/identity.js';
import { TenantError } from '../model/error.js';
import { assertGrantAuthority } from '../policies/authorization.js';
import { managementEvent } from './management-event.js';

export class BusinessGrantAdministrationService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string,
    private readonly clock: Clock, private readonly securityChanges: SecurityChangeCoordinator) {}

  async revokeGrant(actor: TenantContext, grantId: string,
    options?: { readonly expectedVersion: number; readonly targetTenantId: string; readonly requestId?: string }): Promise<SecurityChangeResult<AccessGrant>> {
    actor = snapshotActorContext(actor);
    if (options && (!Number.isSafeInteger(options.expectedVersion) || options.expectedVersion < 1 || !validId(options.targetTenantId) ||
        options.requestId !== undefined && !validId(options.requestId))) {
      throw new TenantError('INVALID_INPUT');
    }
    const grant = await this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actor);
      const current = await tx.businessGrants.getAccessGrant(grantId);
      if (!current) throw new TenantError('NOT_FOUND');
      await tx.management.checkManagement(actor, current.targetTenantId, 'grant:revoke');
      if (options && current.targetTenantId !== options.targetTenantId) throw new TenantError('NOT_FOUND');
      if (options && current.version !== options.expectedVersion) throw new TenantError('VERSION_CONFLICT');
      if (current.state !== 'ACTIVE') throw new TenantError('VERSION_CONFLICT');
      return current;
    });
    const target: GrantSecurityTarget = { kind: 'GRANT', targetId: grant.id, expectedVersion: grant.version,
      ...(options?.requestId === undefined ? {} : { requestId: options.requestId }) };
    return this.securityChanges.run(actor, target,
      (tx, persisted) => this.authorize(tx, actor, persisted, options?.targetTenantId),
      (tx, persisted) => this.mutate(tx, actor, persisted));
  }

  async listTenantGrants(actor: TenantContext, tenantId: string, limit = 20, cursor?: string): Promise<AccessGrantPage> {
    actor = snapshotActorContext(actor);
    if (!actor || typeof actor.subjectId !== 'string' || !actor.subjectId || !validId(tenantId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TenantError('INVALID_INPUT');
    }
    const afterGrantId = cursor === undefined ? undefined : decodeGrantCursor(cursor, tenantId);
    return this.uow.transaction(async tx => {
      await tx.identities.verifyIdentity(actor);
      if (!await tx.tenants.get(tenantId)) throw new TenantError('NOT_FOUND');
      await tx.management.checkManagement(actor, tenantId, 'grant:read');
      if (!tx.businessGrants.listByTenantPage) throw new TenantError('CONFLICT');
      const rows = await tx.businessGrants.listByTenantPage(tenantId, limit + 1, afterGrantId);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return Object.freeze({
        items: Object.freeze(items),
        nextCursor: rows.length > limit && last ? encodeGrantCursor(tenantId, last.id) : null,
      });
    });
  }

  resumeRevokeGrant(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<AccessGrant>> {
    actor = snapshotActorContext(actor);
    return this.securityChanges.resume<GrantSecurityTarget, AccessGrant>(actor, intentId, 'GRANT',
      (tx, target) => this.authorize(tx, actor, target),
      (tx, target) => this.mutate(tx, actor, target));
  }

  private async authorize(tx: TransactionScope, actor: TenantContext, target: GrantSecurityTarget, expectedTenantId?: string): Promise<void> {
    await tx.tenants.lockTree();
    await tx.identities.verifyIdentity(actor);
    const grant = await tx.businessGrants.getAccessGrant(target.targetId);
    if (!grant) throw new TenantError('NOT_FOUND');
    if (expectedTenantId !== undefined && grant.targetTenantId !== expectedTenantId) throw new TenantError('NOT_FOUND');
    // 已完成撤权的intent允许原actor幂等重放；待处理/活动grant仍需当前精确撤权权限。
    if (grant.state === 'ACTIVE') await tx.management.checkManagement(actor, grant.targetTenantId, 'grant:revoke');
  }

  private async mutate(tx: TransactionScope, actor: TenantContext, target: GrantSecurityTarget): Promise<AccessGrant> {
    const revoked = await tx.businessGrants.revokeAccessGrant(target.targetId, target.expectedVersion);
    await managementEvent(tx, this.nextId, this.clock, actor.subjectId, `grant:${target.targetId}`, revoked.version, 'business-grant.revoke');
    return revoked;
  }
}

export interface PatchBusinessGrantCommand {
  readonly sourceTenantId: string;
  readonly expectedVersion: number;
  readonly subjectId?: string;
  readonly targetTenantId?: string;
  readonly resource?: string;
  readonly actions?: readonly string[];
  readonly includeDescendants?: boolean;
  readonly expiresAt?: string;
  readonly requestId?: string;
}

/** 更新授权先固定不可变变更快照，再经安全屏障排空旧grant许可后CAS写入。 */
export class BusinessGrantPatchService {
  constructor(private readonly uow: UnitOfWork, private readonly nextId: () => string,
    private readonly clock: Clock, private readonly securityChanges: SecurityChangeCoordinator,
    private readonly policy: GrantAuthorityPolicy) {}

  async patchGrant(actor: TenantContext, grantId: string, command: PatchBusinessGrantCommand): Promise<SecurityChangeResult<AccessGrant>> {
    actor = snapshotActorContext(actor);
    validateGrantPatch(grantId,command);
    const prepared = await this.uow.transaction(async tx => {
      await tx.tenants.lockTree();
      await tx.identities.verifyIdentity(actor);
      const current = await tx.businessGrants.getAccessGrant(grantId);
      if (!current || current.targetTenantId !== command.sourceTenantId) throw new TenantError('NOT_FOUND');
      if (current.version !== command.expectedVersion || current.state !== 'ACTIVE') throw new TenantError('VERSION_CONFLICT');
      await tx.management.checkManagement(actor,current.targetTenantId,'grant:revoke');
      return nextGrant(current,command);
    });
    await this.assertIssueAuthority(actor,prepared);
    const target: GrantSecurityTarget = {
      kind:'GRANT',targetId:grantId,expectedVersion:command.expectedVersion,
      ...(command.requestId === undefined ? {} : {requestId:command.requestId}),
      intentOperation:'GRANT_PATCH',
      patch:Object.freeze({sourceTenantId:command.sourceTenantId,targetTenantId:prepared.targetTenantId,
        subjectId:prepared.subjectId,resource:prepared.resource,actions:Object.freeze([...prepared.actions]),
        includeDescendants:prepared.includeDescendants,expiresAt:prepared.expiresAt}),
    };
    return this.securityChanges.run(actor,target,
      (tx,persisted) => this.authorizePatch(tx,actor,persisted),
      (tx,persisted) => this.mutatePatch(tx,actor,persisted));
  }

  async resumePatchGrant(actor: TenantContext, intentId: string): Promise<SecurityChangeResult<AccessGrant>> {
    actor = snapshotActorContext(actor);
    return this.securityChanges.resume<GrantSecurityTarget,AccessGrant>(actor,intentId,'GRANT',
      (tx,target) => this.authorizePatch(tx,actor,target),
      (tx,target) => this.mutatePatch(tx,actor,target));
  }

  private async authorizePatch(tx: TransactionScope, actor: TenantContext, target: GrantSecurityTarget): Promise<void> {
    const patch = requireGrantPatch(target);
    await tx.tenants.lockTree();
    await tx.identities.verifyIdentity(actor);
    const current = await tx.businessGrants.getAccessGrant(target.targetId);
    if (!current || current.targetTenantId !== patch.sourceTenantId) throw new TenantError('NOT_FOUND');
    if (current.state !== 'ACTIVE' || current.version !== target.expectedVersion) throw new TenantError('VERSION_CONFLICT');
    await tx.management.checkManagement(actor,patch.sourceTenantId,'grant:revoke');
    await this.assertIssueAuthority(actor,{...current,...patch});
  }

  private async mutatePatch(tx: TransactionScope, actor: TenantContext, target: GrantSecurityTarget): Promise<AccessGrant> {
    const patch = requireGrantPatch(target);
    const current = await tx.businessGrants.getAccessGrant(target.targetId);
    if (!current || current.targetTenantId !== patch.sourceTenantId) throw new TenantError('NOT_FOUND');
    if (current.version !== target.expectedVersion || current.state !== 'ACTIVE') throw new TenantError('VERSION_CONFLICT');
    const updated = await tx.businessGrants.updateAccessGrant({...current,...patch,version:current.version+1},target.expectedVersion);
    await managementEvent(tx,this.nextId,this.clock,actor.subjectId,`grant:${updated.id}`,updated.version,'business-grant.update',target.requestId);
    return updated;
  }

  private async assertIssueAuthority(actor: TenantContext, grant: AccessGrant): Promise<void> {
    const authority = await this.policy.grantAuthority(actor,{targetTenantId:grant.targetTenantId,resource:grant.resource,actions:grant.actions});
    assertGrantAuthority(actor.subjectId,grant,authority,Date.parse(this.clock.now()));
  }
}

function validateGrantPatch(grantId: string, command: PatchBusinessGrantCommand): void {
  if (!validId(grantId) || !command || !validId(command.sourceTenantId) || !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 1 ||
      !['subjectId','targetTenantId','resource','actions','includeDescendants','expiresAt'].some(key => (command as unknown as Record<string,unknown>)[key] !== undefined) ||
      command.subjectId !== undefined && !validId(command.subjectId) || command.targetTenantId !== undefined && !validId(command.targetTenantId) ||
      command.resource !== undefined && (!validId(command.resource) || command.resource === '*') ||
      command.actions !== undefined && (!Array.isArray(command.actions) || command.actions.length < 1 || command.actions.length > 64 ||
        new Set(command.actions).size !== command.actions.length || !command.actions.every(validId) || command.actions.includes('*')) ||
      command.includeDescendants !== undefined && typeof command.includeDescendants !== 'boolean' ||
      command.expiresAt !== undefined && (typeof command.expiresAt !== 'string' || !Number.isFinite(Date.parse(command.expiresAt))) ||
      command.requestId !== undefined && !validId(command.requestId)) throw new TenantError('INVALID_INPUT');
}

function nextGrant(current: AccessGrant, command: PatchBusinessGrantCommand): AccessGrant {
  return Object.freeze({id:current.id,subjectId:command.subjectId ?? current.subjectId,
    targetTenantId:command.targetTenantId ?? current.targetTenantId,resource:command.resource ?? current.resource,
    actions:Object.freeze([...(command.actions ?? current.actions)]),includeDescendants:command.includeDescendants ?? current.includeDescendants,
    validFrom:current.validFrom,expiresAt:command.expiresAt === undefined ? current.expiresAt : new Date(command.expiresAt).toISOString(),
    state:'ACTIVE',version:current.version});
}

function requireGrantPatch(target: GrantSecurityTarget) {
  const patch = target?.patch as unknown;
  if (target?.intentOperation !== 'GRANT_PATCH' || !isGrantPatchSnapshot(patch)) throw new TenantError('CONFLICT');
  return patch;
}

function isGrantPatchSnapshot(value: unknown): value is NonNullable<GrantSecurityTarget['patch']> {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const keys = Reflect.ownKeys(value);
    const expected = ['sourceTenantId','targetTenantId','subjectId','resource','actions','includeDescendants','expiresAt'];
    if (keys.length !== expected.length || keys.some(key => typeof key !== 'string' || !expected.includes(key))) return false;
    const patch = value as Partial<NonNullable<GrantSecurityTarget['patch']>>;
    return validId(patch.sourceTenantId) && validId(patch.targetTenantId) && validId(patch.subjectId)
      && validId(patch.resource) && patch.resource !== '*'
      && Array.isArray(patch.actions) && patch.actions.length > 0 && patch.actions.length <= 64
      && new Set(patch.actions).size === patch.actions.length && patch.actions.every(validId) && !patch.actions.includes('*')
      && typeof patch.includeDescendants === 'boolean' && typeof patch.expiresAt === 'string'
      && Number.isFinite(Date.parse(patch.expiresAt));
  } catch { return false; }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

function encodeGrantCursor(tenantId: string, grantId: string): string {
  return encodeURIComponent(JSON.stringify({ version: 1, tenantId, grantId }));
}

function decodeGrantCursor(cursor: string, tenantId: string): string {
  if (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 1_024) throw new TenantError('INVALID_INPUT');
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).length !== 3 || value.version !== 1 || value.tenantId !== tenantId || !validId(value.grantId)) throw new Error();
    return value.grantId;
  } catch { throw new TenantError('INVALID_INPUT'); }
}
