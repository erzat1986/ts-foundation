import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { BusinessScope, GrantPatchSnapshot, MembershipPatchSnapshot, PermitKind, TenantContext, TenantMoveCommandSnapshot } from '@ts-foundation/tenant-core';
import { MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES, TenantError } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { TransactionQuery } from './tenant-repository.js';
const SAFETY_LOCK = [73002, 1] as const; // 单个foundation控制面schema对应一个installation。
export interface PermitSnapshot { readonly ancestorIds: readonly string[]; readonly grantIds: readonly string[]; readonly treeVersion: number; readonly routeVersion: number | null; readonly routeId?: string; readonly routeSourceId?: string; }
export type SecurityTarget =
  | { readonly kind: 'TENANT'; readonly targetId: string; readonly expectedVersion: number; readonly intentState?: 'PENDING' | 'BLOCKED_AUTH' | 'CONFLICT' | 'COMPLETE' | 'CANCELLED'; readonly intentOperation?: 'SUBTREE_MOVE' | 'TENANT_PURGE'; readonly moveCommand?: TenantMoveCommandSnapshot }
  | { readonly kind: 'SUBJECT' | 'SESSION'; readonly targetId: string; readonly expectedVersion: number }
  | { readonly kind: 'GRANT'; readonly targetId: string; readonly expectedVersion: number; readonly requestId?: string; readonly intentOperation?: 'GRANT_PATCH'; readonly patch?: GrantPatchSnapshot }
  | { readonly kind: 'MEMBERSHIP'; readonly targetId: string; readonly subjectId: string; readonly expectedVersion: number; readonly requestId?: string; readonly intentOperation?: 'MEMBERSHIP_PATCH'; readonly patch?: MembershipPatchSnapshot };
export interface EffectReceipt { readonly providerId: string; readonly receiptReference: string; }
export interface EffectLease { readonly effectId: string; readonly signal: AbortSignal; complete(receipt?: EffectReceipt): Promise<void>; fail(receipt?: EffectReceipt): Promise<void>; unknown(receipt?: EffectReceipt): Promise<void>; release(): Promise<void>; }
type AuthorizePermit = (query: TransactionQuery, blockedGrants: readonly string[]) => Promise<PermitSnapshot>;
type AuthorizeChange = (query: TransactionQuery, target: SecurityTarget) => Promise<void>;
type ReauthorizeChange = (query: TransactionQuery, target: SecurityTarget, intentId: string) => Promise<void>;
type PersistIntent = (query: TransactionQuery, target: SecurityTarget, intentId: string) => Promise<void>;
type MutateChange = (query: TransactionQuery, target: SecurityTarget, intentId: string) => Promise<void>;
interface IntentRow { id: string; kind: SecurityTarget['kind']; operation: string | null; target_id: string; subject_id: string | null; expected_version: number; request_id: string | null; actor_subject_id: string; actor_session_ref: string; state: string; }
const isVersionConflict = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === 'VERSION_CONFLICT';
const isForbidden = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === 'FORBIDDEN';
const isLockTimeout = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03';
const isLastPlatformOwner = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === 'LAST_PLATFORM_OWNER';
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isSnapshotId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.trim() === value;
const isGrantVersionSnapshot = (value: unknown): value is TenantMoveCommandSnapshot['grantVersions'] => Array.isArray(value) &&
  value.length <= MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES && value.every(item => isObject(item) && isSnapshotId(item.id) &&
    Number.isSafeInteger(item.version) && Number(item.version) > 0 && Number(item.version) <= 2147483647) &&
  new Set(value.map(item => (item as { id: string }).id)).size === value.length;
const isGrantDeltaSnapshot = (value: unknown, sourceId: string): value is TenantMoveCommandSnapshot['addedDelta'] => {
  if (!Array.isArray(value) || value.length > MAX_TENANT_MOVE_GRANT_DELTA_ENTRIES || !value.every(item => isObject(item) &&
    ['grantId','subjectId','resource','action','movedTarget'].every(key => isSnapshotId(item[key])))) return false;
  const uniqueEntries = new Set(value.map(item => JSON.stringify([item.grantId,item.subjectId,item.resource,item.action,item.movedTarget])));
  if (uniqueEntries.size !== value.length) return false;
  const groups = new Map<string, Set<string>>();
  for (const item of value) {
    const key = JSON.stringify([item.grantId,item.subjectId,item.resource,item.action]);
    const movedTargets = groups.get(key) ?? new Set<string>();
    movedTargets.add(item.movedTarget as string);
    groups.set(key,movedTargets);
  }
  return [...groups.values()].every(movedTargets => movedTargets.has(sourceId));
};
const isGrantPatchSnapshot = (value: unknown): value is GrantPatchSnapshot => isObject(value) &&
  isSnapshotId(value.sourceTenantId) && isSnapshotId(value.targetTenantId) && isSnapshotId(value.subjectId) &&
  isSnapshotId(value.resource) && value.resource !== '*' && Array.isArray(value.actions) && value.actions.length > 0 &&
  value.actions.every(action => isSnapshotId(action) && action !== '*') && new Set(value.actions).size === value.actions.length &&
  typeof value.includeDescendants === 'boolean' && typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt));
const isMembershipPatchSnapshot = (value: unknown): value is MembershipPatchSnapshot => isObject(value) &&
  isSnapshotId(value.destinationSubjectId) && Number.isSafeInteger(value.destinationExpectedVersion) && Number(value.destinationExpectedVersion) >= 0 && Number(value.destinationExpectedVersion) <= 2_147_483_647 &&
  ['ACTIVE','REVOKED'].includes(String(value.sourceState)) &&
  (value.destinationState === null || value.destinationState === 'ACTIVE' || value.destinationState === 'REVOKED') &&
  ['ACTIVE','REVOKED'].includes(String(value.requestedState));
const deltaGroupKeys = (entries: TenantMoveCommandSnapshot['addedDelta']): Set<string> => new Set(entries.map(item =>
  JSON.stringify([item.grantId,item.subjectId,item.resource,item.action])));
function isTenantMoveCommandSnapshot(target: Extract<SecurityTarget, { kind: 'TENANT' }>): boolean {
  const command = target.moveCommand;
  if (!command || !isSnapshotId(command.sourceParentId) || !isSnapshotId(command.newParentId) || command.sourceParentId === command.newParentId ||
    command.sourceVersion !== target.expectedVersion || !Number.isSafeInteger(command.targetVersion) || command.targetVersion < 1 || command.targetVersion > 2147483647 ||
    !Number.isSafeInteger(command.treeVersion) || command.treeVersion < 1 || command.treeVersion > 2147483647 ||
    typeof command.planHash !== 'string' || !/^[a-f0-9]{64}$/.test(command.planHash) || typeof command.evaluatedAt !== 'string' || !Number.isFinite(Date.parse(command.evaluatedAt)) ||
    new Date(command.evaluatedAt).toISOString() !== command.evaluatedAt || !isGrantVersionSnapshot(command.grantVersions) ||
    !isGrantDeltaSnapshot(command.addedDelta,target.targetId) || !isGrantDeltaSnapshot(command.removedDelta,target.targetId)) return false;
  const grantIds = new Set(command.grantVersions.map(item => item.id));
  if (![...command.addedDelta,...command.removedDelta].every(item => grantIds.has(item.grantId))) return false;
  const addedGroups = deltaGroupKeys(command.addedDelta);
  const removedGroups = deltaGroupKeys(command.removedDelta);
  return [...addedGroups].every(key => !removedGroups.has(key));
}

function resolveIntentOperation(target: SecurityTarget, requested: 'SUBTREE_MOVE' | 'TENANT_PURGE' | 'GRANT_PATCH' | 'MEMBERSHIP_PATCH' | undefined,
  persistIntent: PersistIntent | undefined): 'SUBTREE_MOVE' | 'TENANT_PURGE' | 'GRANT_PATCH' | 'MEMBERSHIP_PATCH' | null {
  if (!persistIntent) {
    switch (target.kind) {
      case 'TENANT':
        if (requested !== undefined || target.intentOperation !== undefined || target.moveCommand !== undefined) throw new TenantError('INVALID_INPUT');
        break;
      case 'GRANT':
      case 'MEMBERSHIP':
        if (requested !== undefined || target.intentOperation !== undefined) throw new TenantError('INVALID_INPUT');
        break;
      case 'SUBJECT':
      case 'SESSION':
        if (requested !== undefined) throw new TenantError('INVALID_INPUT');
        break;
    }
    return null;
  }
  switch (target.kind) {
    case 'TENANT':
      if (target.moveCommand !== undefined) {
        if ((requested !== undefined && requested !== 'SUBTREE_MOVE') || (target.intentOperation !== undefined && target.intentOperation !== 'SUBTREE_MOVE')) {
          throw new TenantError('INVALID_INPUT');
        }
        return 'SUBTREE_MOVE';
      }
      if (requested === 'TENANT_PURGE' && (target.intentOperation === undefined || target.intentOperation === 'TENANT_PURGE')) return 'TENANT_PURGE';
      throw new TenantError('INVALID_INPUT');
    case 'GRANT':
      if (target.intentOperation === 'GRANT_PATCH' && target.patch !== undefined && (requested === undefined || requested === 'GRANT_PATCH')) return 'GRANT_PATCH';
      throw new TenantError('INVALID_INPUT');
    case 'MEMBERSHIP':
      if (target.intentOperation === 'MEMBERSHIP_PATCH' && target.patch !== undefined && (requested === undefined || requested === 'MEMBERSHIP_PATCH')) return 'MEMBERSHIP_PATCH';
      throw new TenantError('INVALID_INPUT');
    case 'SUBJECT':
    case 'SESSION':
      throw new TenantError('INVALID_INPUT');
  }
}

export interface PermitAcquireFailure { readonly effectId: string; readonly registrationAttempted: boolean; }
const permitAcquireFailures = new WeakMap<object, PermitAcquireFailure>();
export function getPermitAcquireFailure(error: unknown): PermitAcquireFailure | undefined {
  return typeof error === 'object' && error !== null ? permitAcquireFailures.get(error) : undefined;
}

// 屏障原语本身不代替身份、grant、路由判定；调用方须提供事务内的资格校验。
export class PgSecurityBarrier {
  private readonly lockTimeoutMs: number;
  private readonly tainted = new WeakSet<PoolClient>();
  constructor(private readonly pool: Pool, options: { lockTimeoutMs?: number } = {}) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
    if (!Number.isSafeInteger(this.lockTimeoutMs) || this.lockTimeoutMs < 1) throw new TenantError('INVALID_INPUT');
  }
  private async lock(client: PoolClient, shared: boolean): Promise<void> {
    try {
      await client.query("SELECT set_config('lock_timeout',$1,false)", [`${this.lockTimeoutMs}ms`]);
      await client.query(shared ? 'SELECT pg_advisory_lock_shared($1,$2)' : 'SELECT pg_advisory_lock($1,$2)', [...SAFETY_LOCK]);
      await client.query("SELECT set_config('lock_timeout','0',false)");
    } catch (error) {
      // SQL可能已取得session锁但响应/清理失败；调用方必须销毁而不能猜测状态。
      this.tainted.add(client);
      throw error;
    }
  }
  /** 控制面发布先排空旧许可，再读取或锁定路由配置。 */
  async withExclusiveTransaction<T>(work: (query: TransactionQuery) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    const onError = (): void => { broken = true; };
    client.on('error', onError);
    try {
      await client.query('BEGIN');
      const result = await this.withQuery(client, query => this.withExclusiveQuery(query, work));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { broken = true; }
      throw error;
    } finally {
      client.removeListener('error', onError);
      client.release(broken);
    }
  }
  /** 在调用方已开启的事务内取得相同的全局排他锁；事务边界由调用方负责。 */
  async withExclusiveQuery<T>(query: TransactionQuery, work: (query: TransactionQuery) => Promise<T>): Promise<T> {
    await query("SELECT set_config('lock_timeout',$1,true)", [`${this.lockTimeoutMs}ms`]);
    await query('SELECT pg_advisory_xact_lock($1,$2)', [...SAFETY_LOCK]);
    return work(query);
  }
  private async register(client: PoolClient): Promise<void> {
    await client.query('BEGIN');
    await client.query("SELECT set_config('lock_timeout',$1,true)", [`${this.lockTimeoutMs}ms`]);
    // 只串行化登记事务；业务副作用继续由session共享锁保护。
    await client.query('SELECT pg_advisory_xact_lock(73003,1)');
  }
  private async withQuery<T>(client: PoolClient, work: (query: TransactionQuery) => Promise<T>): Promise<T> {
    let active = true;
    const query: TransactionQuery = async (sql,values) => {
      if (!active) throw new TenantError('TRANSACTION_CLOSED');
      return client.query(sql,values);
    };
    try { return await work(query); } finally { active = false; }
  }
  private async assertVersion(query: TransactionQuery, target: SecurityTarget): Promise<void> {
    const statements: Record<SecurityTarget['kind'],string> = {
      TENANT: 'SELECT version FROM foundation.tenant WHERE id=$1',
      SUBJECT: 'SELECT session_version AS version FROM foundation.identity_subject WHERE id=$1 AND enabled',
      SESSION: 'SELECT session_version AS version FROM foundation.identity_session WHERE id::text=$1',
      GRANT: 'SELECT version FROM foundation.access_grant WHERE id=$1',
      MEMBERSHIP: 'SELECT version FROM foundation.membership WHERE tenant_id=$1 AND subject_id=$2',
    };
    if (target.kind === 'MEMBERSHIP' && (!target.subjectId || target.subjectId.length > 128)) throw new TenantError('INVALID_INPUT');
    const result = await query<{ version: number }>(statements[target.kind],target.kind === 'MEMBERSHIP' ? [target.targetId,target.subjectId] : [target.targetId]);
    if (!result.rows[0]) throw new TenantError('NOT_FOUND');
    if (result.rows[0].version !== target.expectedVersion) throw new TenantError('VERSION_CONFLICT');
  }
  private async unlock(client: PoolClient, shared: boolean): Promise<void> {
    await client.query(shared ? 'SELECT pg_advisory_unlock_shared($1,$2)' : 'SELECT pg_advisory_unlock($1,$2)', [...SAFETY_LOCK]);
    await client.query("SELECT set_config('lock_timeout','0',false)");
  }
  async acquire(actor: TenantContext, scope: BusinessScope, kind: PermitKind, authorize: AuthorizePermit, effectProviderId?: string): Promise<EffectLease> {
    assertTrustedContext(actor);
    if ((kind === 'EFFECT') !== (effectProviderId !== undefined) || (effectProviderId !== undefined && (!/^[A-Za-z0-9._-]{1,64}$/.test(effectProviderId)))) throw new TenantError('INVALID_INPUT');
    const client = await this.pool.connect();
    const controller = new AbortController();
    let released = false; let locked = false; let registration = false; let effectRegistrationAttempted = false; let terminal = false; let unknownOutcome = false;
    const releaseClient = (broken = false): void => { if (!released) { released = true; client.release(broken); } };
    const onError = (): void => { controller.abort(new TenantError('UNKNOWN_EFFECT')); releaseClient(true); };
    client.on('error', onError);
    const effectId = randomUUID();
    try {
      await this.lock(client, true); locked = true;
      registration = true; await this.register(client);
      const pending = await client.query<IntentRow>("SELECT * FROM foundation.security_intent WHERE state NOT IN ('COMPLETE','CANCELLED')");
      const blockedGrants = pending.rows.filter(i => i.kind === 'GRANT').map(i => i.target_id);
      const snapshot = await this.withQuery(client,query => authorize(query,blockedGrants));
      if (!snapshot.ancestorIds.includes(scope.targetTenantId) || snapshot.ancestorIds.length > 64 || new Set(snapshot.ancestorIds).size !== snapshot.ancestorIds.length) throw new TenantError('INVALID_TREE');
      if (snapshot.grantIds.some(id => blockedGrants.includes(id))) throw new TenantError('SECURITY_PENDING');
      if (pending.rows.some(i => (i.kind === 'TENANT' && snapshot.ancestorIds.includes(i.target_id)) || (i.kind === 'SUBJECT' && i.target_id === actor.subjectId) || (i.kind === 'SESSION' && i.target_id === actor.sessionRef) || (i.kind === 'MEMBERSHIP' && i.target_id === scope.targetTenantId && i.subject_id === actor.subjectId))) throw new TenantError('SECURITY_PENDING');
      const freeze = await client.query<{ mode: string }>('SELECT mode FROM foundation.security_freeze WHERE tenant_id=ANY($1::text[])', [snapshot.ancestorIds]);
      if (freeze.rows.some(f => f.mode === 'ALL_FROZEN' || kind !== 'READ')) throw new TenantError('TENANT_FROZEN');
      if (snapshot.routeVersion === null) {
        if (snapshot.routeId !== undefined || snapshot.routeSourceId !== undefined) throw new TenantError('INVALID_INPUT');
      } else if (kind === 'EFFECT' || !Number.isSafeInteger(snapshot.routeVersion) || snapshot.routeVersion < 1
        || snapshot.routeVersion > 2_147_483_647 || !isSnapshotId(snapshot.routeId) || snapshot.routeId.length > 128
        || !isSnapshotId(snapshot.routeSourceId) || snapshot.routeSourceId.length > 128) {
        throw new TenantError('INVALID_INPUT');
      }
      effectRegistrationAttempted = true;
      await client.query('INSERT INTO foundation.security_effect(id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,route_version,ancestor_ids,grant_ids,backend_pid,state,provider_id,route_id,route_source_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,pg_backend_pid(),$13,$14,$15,$16)', [effectId,actor.subjectId,actor.sessionRef,scope.targetTenantId,scope.resource,scope.action,kind,actor.identityVersion,snapshot.treeVersion,snapshot.routeVersion,snapshot.ancestorIds,snapshot.grantIds,'STARTED',effectProviderId ?? null,snapshot.routeId ?? null,snapshot.routeSourceId ?? null]);
      await client.query('COMMIT'); registration = false;
      return {
        effectId, signal: controller.signal,
        complete: async receipt => {
          if (controller.signal.aborted || unknownOutcome || released) throw new TenantError('UNKNOWN_EFFECT');
          this.assertReceipt(kind, effectProviderId, receipt);
          const done = await client.query("UPDATE foundation.security_effect SET state='SUCCEEDED',receipt_reference=$2 WHERE id=$1 AND state='STARTED' AND ($3::text IS NULL OR provider_id=$3)", [effectId,receipt?.receiptReference ?? null,receipt?.providerId ?? null]);
          if (done.rowCount !== 1) throw new TenantError('UNKNOWN_EFFECT');
          terminal = true;
        },
        fail: async receipt => {
          if (controller.signal.aborted || unknownOutcome || released) throw new TenantError('UNKNOWN_EFFECT');
          this.assertReceipt(kind, effectProviderId, receipt);
          const done = kind === 'EFFECT'
            ? await client.query("UPDATE foundation.security_effect SET state='FAILED',receipt_reference=$2 WHERE id=$1 AND state='STARTED' AND provider_id=$3", [effectId,receipt!.receiptReference,receipt!.providerId])
            : await client.query("UPDATE foundation.security_effect SET state='FAILED' WHERE id=$1 AND state='STARTED' AND provider_id IS NULL", [effectId]);
          if (done.rowCount !== 1) throw new TenantError('UNKNOWN_EFFECT');
          terminal = true;
        },
        unknown: async receipt => {
          if (receipt) this.assertReceipt(kind, effectProviderId, receipt);
          const sql = "UPDATE foundation.security_effect SET state='UNKNOWN',receipt_reference=COALESCE($2,receipt_reference) WHERE id=$1 AND state='STARTED'";
          if (released) await this.pool.query(sql,[effectId,receipt?.receiptReference ?? null]); else await client.query(sql,[effectId,receipt?.receiptReference ?? null]);
          unknownOutcome = true; terminal = true;
        },
        release: async () => {
          try {
            if (!terminal) {
              const sql = "UPDATE foundation.security_effect SET state='UNKNOWN' WHERE id=$1 AND state='STARTED'";
              if (released) await this.pool.query(sql,[effectId]); else await client.query(sql,[effectId]);
            }
            if (!released && locked) await this.unlock(client,true);
          } catch (error) { releaseClient(true); throw error; } finally { client.removeListener('error',onError); releaseClient(); }
        },
      };
    } catch (error) {
      if (error && (typeof error === 'object' || typeof error === 'function')) {
        permitAcquireFailures.set(error as object, { effectId, registrationAttempted: effectRegistrationAttempted });
      }
      try { if (registration && !released) await client.query('ROLLBACK'); if (locked && !released) await this.unlock(client,true); }
      catch { releaseClient(true); }
      finally { client.removeListener('error',onError); releaseClient(this.tainted.has(client)); }
      throw error;
    }
  }
  private assertReceipt(kind: PermitKind, providerId: string | undefined, receipt: EffectReceipt | undefined): void {
    if (kind !== 'EFFECT') {
      if (receipt) throw new TenantError('INVALID_INPUT');
      return;
    }
    if (!receipt || receipt.providerId !== providerId || !receipt.receiptReference || receipt.receiptReference.length > 512) throw new TenantError('INVALID_INPUT');
  }
  async prepare(actor: TenantContext, target: SecurityTarget, authorize: AuthorizeChange, persistIntent?: PersistIntent,
    operation?: 'SUBTREE_MOVE' | 'TENANT_PURGE' | 'GRANT_PATCH' | 'MEMBERSHIP_PATCH'): Promise<{ id: string; requestId?: string }> {
    assertTrustedContext(actor);
    if (!['TENANT','SUBJECT','SESSION','GRANT','MEMBERSHIP'].includes(target.kind) || !target.targetId || !Number.isSafeInteger(target.expectedVersion) || target.expectedVersion < 1 || target.expectedVersion > 2147483647) throw new TenantError('INVALID_INPUT');
    const canPersistMove = target.kind === 'TENANT' && target.moveCommand !== undefined && isTenantMoveCommandSnapshot(target);
    const canPersistTenantPurge = target.kind === 'TENANT' && operation === 'TENANT_PURGE' && target.moveCommand === undefined;
    const canPersistGrantPatch = target.kind === 'GRANT' && target.intentOperation === 'GRANT_PATCH' && isGrantPatchSnapshot(target.patch);
    const canPersistMembershipPatch = target.kind === 'MEMBERSHIP' && target.intentOperation === 'MEMBERSHIP_PATCH' && isMembershipPatchSnapshot(target.patch);
    const operationPersistenceInvalid = operation !== undefined && (!persistIntent ||
      (operation === 'TENANT_PURGE' ? !canPersistTenantPurge : operation === 'GRANT_PATCH' ? !canPersistGrantPatch : operation === 'MEMBERSHIP_PATCH' ? !canPersistMembershipPatch : !canPersistMove));
    if (persistIntent && !(canPersistMove || canPersistTenantPurge || canPersistGrantPatch || canPersistMembershipPatch) || operationPersistenceInvalid ||
      target.kind === 'TENANT' && target.moveCommand !== undefined && (!persistIntent || !isTenantMoveCommandSnapshot(target)) ||
      operation === 'SUBTREE_MOVE' && target.kind === 'TENANT' && target.moveCommand === undefined ||
      operation === 'TENANT_PURGE' && target.kind === 'TENANT' && target.moveCommand !== undefined ||
      target.kind === 'GRANT' && (target.patch !== undefined || target.intentOperation !== undefined) && !canPersistGrantPatch ||
      target.kind === 'MEMBERSHIP' && (target.patch !== undefined || target.intentOperation !== undefined) && !canPersistMembershipPatch) throw new TenantError('INVALID_INPUT');
    const intentOperation = resolveIntentOperation(target, operation, persistIntent);
    const targetSubjectId = target.kind === 'MEMBERSHIP' ? target.subjectId : null;
    if (target.kind === 'MEMBERSHIP' && (!targetSubjectId || targetSubjectId.length > 128)) throw new TenantError('INVALID_INPUT');
    const client = await this.pool.connect(); let locked = false; let broken = false; let registration = false;
    const onError = (): void => { broken = true; }; client.on('error',onError);
    try {
      await this.lock(client,true); locked = true;
      registration = true; await this.register(client);
      await this.withQuery(client,query => authorize(query,target));
      await this.assertVersion((sql,values) => client.query(sql,values),target);
      if (target.kind === 'MEMBERSHIP' && !canPersistMembershipPatch) {
        const pending=await client.query(`SELECT 1 FROM foundation.security_intent WHERE kind='MEMBERSHIP' AND target_id=$1
          AND subject_id=$2 AND state NOT IN ('COMPLETE','CANCELLED') LIMIT 1`,[target.targetId,target.subjectId]);
        if (pending.rowCount) throw new TenantError('SECURITY_PENDING');
      }
      if (target.kind === 'GRANT' && canPersistGrantPatch) {
        const pending = await client.query<{
          id: string; request_id: string | null; source_tenant_id: string; target_tenant_id: string; subject_id: string; resource: string;
          actions: string[]; include_descendants: boolean; expires_at: Date | string;
        }>(`SELECT i.id,i.request_id,p.source_tenant_id,p.target_tenant_id,p.subject_id,p.resource,p.actions,p.include_descendants,p.expires_at
          FROM foundation.security_intent i JOIN foundation.grant_patch_intent p ON p.intent_id=i.id
          WHERE i.kind='GRANT' AND i.operation='GRANT_PATCH' AND i.target_id=$1 AND i.expected_version=$2
            AND i.actor_subject_id=$3 AND i.actor_session_ref=$4 AND i.state NOT IN ('COMPLETE','CANCELLED')
          FOR UPDATE OF i,p`,[target.targetId,target.expectedVersion,actor.subjectId,actor.sessionRef]);
        const existing = pending.rows[0];
        if (existing) {
          const proposed = target.patch!;
          if (existing.source_tenant_id !== proposed.sourceTenantId || existing.target_tenant_id !== proposed.targetTenantId ||
            existing.subject_id !== proposed.subjectId || existing.resource !== proposed.resource ||
            JSON.stringify(existing.actions) !== JSON.stringify(proposed.actions) ||
            existing.include_descendants !== proposed.includeDescendants ||
            new Date(existing.expires_at).toISOString() !== new Date(proposed.expiresAt).toISOString()) throw new TenantError('CONFLICT');
          await client.query('COMMIT'); registration = false;
          return { id: existing.id,...(existing.request_id ? {requestId:existing.request_id} : {}) };
        }
      }
      if (target.kind === 'MEMBERSHIP' && canPersistMembershipPatch) {
        const destinationPending=await client.query(`SELECT 1 FROM foundation.security_intent
          WHERE kind='MEMBERSHIP' AND target_id=$1 AND subject_id=$2 AND state NOT IN ('COMPLETE','CANCELLED')
          LIMIT 1`,[target.targetId,target.patch!.destinationSubjectId]);
        if (target.patch!.destinationSubjectId!==target.subjectId && destinationPending.rowCount) throw new TenantError('SECURITY_PENDING');
        const pending = await client.query<{id:string;operation:string|null;request_id:string|null;actor_subject_id:string;actor_session_ref:string;
          source_state:'ACTIVE'|'REVOKED';destination_subject_id:string;destination_expected_version:number;
          destination_state:'ACTIVE'|'REVOKED'|null;requested_state:'ACTIVE'|'REVOKED'}>(`SELECT i.id,i.operation,i.request_id,i.actor_subject_id,i.actor_session_ref,
            p.source_state,p.destination_subject_id,p.destination_expected_version,p.destination_state,p.requested_state
          FROM foundation.security_intent i LEFT JOIN foundation.membership_patch_intent p ON p.intent_id=i.id
          WHERE i.kind='MEMBERSHIP' AND i.target_id=$1 AND i.subject_id=$2 AND i.state NOT IN ('COMPLETE','CANCELLED') FOR UPDATE OF i`,
        [target.targetId,target.subjectId]);
        const existing=pending.rows[0];
        if (existing) {
          if (existing.operation!=='MEMBERSHIP_PATCH' || existing.actor_subject_id!==actor.subjectId || existing.actor_session_ref!==actor.sessionRef ||
            existing.source_state===undefined || existing.destination_subject_id===undefined) throw new TenantError('SECURITY_PENDING');
          const proposed=target.patch!;
          if (existing.source_state!==proposed.sourceState || existing.destination_subject_id!==proposed.destinationSubjectId ||
            existing.destination_expected_version!==proposed.destinationExpectedVersion || existing.destination_state!==proposed.destinationState ||
            existing.requested_state!==proposed.requestedState) throw new TenantError('CONFLICT');
          await client.query('COMMIT'); registration=false;
          return {id:existing.id,...(existing.request_id ? {requestId:existing.request_id} : {})};
        }
      }
      const id = randomUUID();
      // 与许可登记共用短事务锁；提交阻断标记后才返回票据。
      const requestId = target.kind === 'MEMBERSHIP' || target.kind === 'GRANT' ? target.requestId ?? null : null;
      await client.query("INSERT INTO foundation.security_intent(id,kind,operation,target_id,subject_id,expected_version,request_id,actor_subject_id,actor_session_ref,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING')", [id,target.kind,intentOperation,target.targetId,targetSubjectId,target.expectedVersion,requestId,actor.subjectId,actor.sessionRef]);
      if (persistIntent) await this.withQuery(client,query => persistIntent(query,target,id));
      await client.query('COMMIT'); registration = false;
      return { id,...(target.kind === 'GRANT' || target.kind === 'MEMBERSHIP' ? target.requestId ? {requestId:target.requestId} : {} : {}) };
    } finally {
      try { if (registration && !broken) await client.query('ROLLBACK'); if (locked && !broken && !this.tainted.has(client)) await this.unlock(client,true); } catch { broken = true; }
      client.removeListener('error',onError); client.release(broken || this.tainted.has(client));
    }
  }
  async finish(actor: TenantContext, intentId: string, authorize: ReauthorizeChange, mutate: MutateChange, expectedKind?: SecurityTarget['kind']): Promise<'PENDING' | 'COMPLETE'> {
    assertTrustedContext(actor);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(intentId)) throw new TenantError('NOT_FOUND');
    const client = await this.pool.connect(); let locked = false; let transaction = false; let broken = false; let failureRecorded = false; let checkingTargetVersion = false;
    const onError = (): void => { broken = true; }; client.on('error',onError);
    try {
      const initial = await client.query<IntentRow>('SELECT * FROM foundation.security_intent WHERE id=$1',[intentId]);
      if (!initial.rows[0]) throw new TenantError('NOT_FOUND');
      if (initial.rows[0].actor_subject_id !== actor.subjectId
        || (initial.rows[0].operation !== 'TENANT_PURGE' && initial.rows[0].actor_session_ref !== actor.sessionRef)) throw new TenantError('FORBIDDEN');
      try { await this.lock(client,false); locked = true; }
      catch (error) { if (isLockTimeout(error)) return 'PENDING'; throw error; }
      await client.query('BEGIN'); transaction = true;
      const result = await client.query<IntentRow>('SELECT * FROM foundation.security_intent WHERE id=$1 FOR UPDATE', [intentId]);
      const intent = result.rows[0];
      if (!intent) throw new TenantError('NOT_FOUND');
      if (intent.actor_subject_id !== actor.subjectId
        || (intent.operation !== 'TENANT_PURGE' && intent.actor_session_ref !== actor.sessionRef)) throw new TenantError('FORBIDDEN');
      if (expectedKind !== undefined && intent.kind !== expectedKind) throw new TenantError('INVALID_INPUT');
      let target: SecurityTarget = intent.kind === 'MEMBERSHIP'
        ? { kind: intent.kind, targetId: intent.target_id, subjectId: intent.subject_id ?? '', expectedVersion: intent.expected_version,
          ...(intent.request_id ? { requestId: intent.request_id } : {}) }
        : intent.kind === 'GRANT'
          ? { kind: intent.kind, targetId: intent.target_id, expectedVersion: intent.expected_version,
            ...(intent.request_id ? { requestId: intent.request_id } : {}) }
          : { kind: intent.kind, targetId: intent.target_id, expectedVersion: intent.expected_version };
      if (intent.kind === 'TENANT' && target.kind === 'TENANT') {
        if (!['PENDING','BLOCKED_AUTH','CONFLICT','COMPLETE','CANCELLED'].includes(intent.state)) throw new TenantError('INVALID_TREE');
        if (intent.operation !== null && intent.operation !== 'SUBTREE_MOVE' && intent.operation !== 'TENANT_PURGE') throw new TenantError('INVALID_TREE');
        target = { ...target, intentState: intent.state as NonNullable<typeof target.intentState>, ...(intent.operation === 'SUBTREE_MOVE' || intent.operation === 'TENANT_PURGE' ? { intentOperation: intent.operation } : {}) };
        const command = await client.query<{
          source_parent_id: string; new_parent_id: string; source_version: number; plan_hash: string; target_version: number; tree_version: number; evaluated_at: Date | string;
          grant_versions: unknown; added_delta: unknown; removed_delta: unknown;
        }>('SELECT source_parent_id,new_parent_id,source_version,plan_hash,target_version,tree_version,evaluated_at,grant_versions,added_delta,removed_delta FROM foundation.tenant_move_command WHERE intent_id=$1 FOR UPDATE', [intentId]);
        const row = command.rows[0];
        if ((intent.operation === 'SUBTREE_MOVE') !== (command.rows.length === 1)) throw new TenantError('INVALID_TREE');
        if (row) {
          if (!row.source_parent_id || !row.new_parent_id || !/^[a-f0-9]{64}$/.test(row.plan_hash) ||
            !Number.isSafeInteger(row.source_version) || row.source_version !== target.expectedVersion ||
            !Number.isSafeInteger(row.target_version) || !Number.isSafeInteger(row.tree_version) || !Number.isFinite(Date.parse(String(row.evaluated_at))) ||
            !isGrantVersionSnapshot(row.grant_versions) || !isGrantDeltaSnapshot(row.added_delta,target.targetId) || !isGrantDeltaSnapshot(row.removed_delta,target.targetId)) throw new TenantError('INVALID_TREE');
          target = { ...target, moveCommand: { sourceParentId: row.source_parent_id, sourceVersion: row.source_version, newParentId: row.new_parent_id,
            planHash: row.plan_hash, targetVersion: row.target_version, treeVersion: row.tree_version, evaluatedAt: new Date(row.evaluated_at).toISOString(),
            grantVersions: row.grant_versions, addedDelta: row.added_delta, removedDelta: row.removed_delta } };
          if (!isTenantMoveCommandSnapshot(target)) throw new TenantError('INVALID_TREE');
        }
      }
      if (intent.kind === 'GRANT' && target.kind === 'GRANT') {
        if (intent.operation !== null && intent.operation !== 'GRANT_PATCH') throw new TenantError('INVALID_TREE');
        const command = await client.query<{
          source_tenant_id: string; target_tenant_id: string; subject_id: string; resource: string;
          actions: string[]; include_descendants: boolean; expires_at: Date | string;
        }>(`SELECT source_tenant_id,target_tenant_id,subject_id,resource,actions,include_descendants,expires_at
          FROM foundation.grant_patch_intent WHERE intent_id=$1 FOR UPDATE`,[intentId]);
        const row = command.rows[0];
        if ((intent.operation === 'GRANT_PATCH') !== (command.rows.length === 1)) throw new TenantError('INVALID_TREE');
        if (row) {
          const patch: GrantPatchSnapshot = {sourceTenantId:row.source_tenant_id,targetTenantId:row.target_tenant_id,
            subjectId:row.subject_id,resource:row.resource,actions:row.actions,includeDescendants:row.include_descendants,
            expiresAt:new Date(row.expires_at).toISOString()};
          if (!isGrantPatchSnapshot(patch)) throw new TenantError('INVALID_TREE');
          target = {...target,intentOperation:'GRANT_PATCH',patch};
        }
      }
      if (intent.kind === 'MEMBERSHIP' && target.kind === 'MEMBERSHIP') {
        if (intent.operation !== null && intent.operation !== 'MEMBERSHIP_PATCH') throw new TenantError('INVALID_TREE');
        const command=await client.query<{source_state:'ACTIVE'|'REVOKED';destination_subject_id:string;destination_expected_version:number;
          destination_state:'ACTIVE'|'REVOKED'|null;requested_state:'ACTIVE'|'REVOKED'}>(`SELECT source_state,destination_subject_id,destination_expected_version,
            destination_state,requested_state FROM foundation.membership_patch_intent WHERE intent_id=$1 FOR UPDATE`,[intentId]);
        const row=command.rows[0];
        if ((intent.operation==='MEMBERSHIP_PATCH') !== (command.rows.length===1)) throw new TenantError('INVALID_TREE');
        if (row) {
          const patch:MembershipPatchSnapshot={sourceState:row.source_state,destinationSubjectId:row.destination_subject_id,
            destinationExpectedVersion:Number(row.destination_expected_version),destinationState:row.destination_state,requestedState:row.requested_state};
          if (!isMembershipPatchSnapshot(patch)) throw new TenantError('INVALID_TREE');
          target={...target,intentOperation:'MEMBERSHIP_PATCH',patch};
        }
      }
      if (intent.state === 'CANCELLED') throw new TenantError('VERSION_CONFLICT');
      if (intent.state === 'COMPLETE') { await client.query('COMMIT'); transaction = false; return 'COMPLETE'; }
      try { await this.withQuery(client,query => authorize(query,target,intentId)); }
      catch (error) {
        await client.query('ROLLBACK'); transaction = false;
        const state = isVersionConflict(error) ? 'CONFLICT' : isLastPlatformOwner(error) ? 'CANCELLED'
          : isForbidden(error) ? 'BLOCKED_AUTH' : undefined;
        if (state === undefined) throw error;
        await client.query("UPDATE foundation.security_intent SET state=$2 WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId,state]);
        failureRecorded = true;
        throw error;
      }
      checkingTargetVersion = true;
      await this.assertVersion((sql,values) => client.query(sql,values),target);
      checkingTargetVersion = false;
      const unresolved = await client.query("SELECT 1 FROM foundation.security_effect WHERE state IN ('STARTED','UNKNOWN') AND (($1='TENANT' AND $2=ANY(ancestor_ids)) OR ($1='SUBJECT' AND actor_subject_id=$2) OR ($1='SESSION' AND actor_session_ref=$2) OR ($1='GRANT' AND $2=ANY(grant_ids)) OR ($1='MEMBERSHIP' AND target_tenant_id=$2 AND actor_subject_id=$3)) LIMIT 1", [intent.kind,intent.target_id,intent.subject_id]);
      if (unresolved.rowCount) { await client.query('ROLLBACK'); transaction = false; return 'PENDING'; }
      await this.withQuery(client,query => mutate(query,target,intentId));
      await client.query("UPDATE foundation.security_intent SET state='COMPLETE' WHERE id=$1",[intentId]);
      await client.query('COMMIT'); transaction = false;
      return 'COMPLETE';
    } catch (error) {
      if (transaction && !broken) { try { await client.query('ROLLBACK'); transaction = false; } catch { broken = true; } }
      if (!failureRecorded && !broken && isLastPlatformOwner(error)) await client.query("UPDATE foundation.security_intent SET state='CANCELLED' WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId]);
      else if (!failureRecorded && !broken && (isVersionConflict(error) || (checkingTargetVersion && typeof error === 'object' && error !== null && 'code' in error && error.code === 'NOT_FOUND'))) await client.query("UPDATE foundation.security_intent SET state='CONFLICT' WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId]);
      else if (!failureRecorded && !broken && isForbidden(error)) await client.query("UPDATE foundation.security_intent SET state='BLOCKED_AUTH' WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId]);
      throw error;
    } finally {
      try { if (locked && !broken && !this.tainted.has(client)) await this.unlock(client,false); else if (!broken && !this.tainted.has(client)) await client.query("SELECT set_config('lock_timeout','0',false)"); } catch { broken = true; }
      client.removeListener('error',onError); client.release(broken || this.tainted.has(client));
    }
  }
}
