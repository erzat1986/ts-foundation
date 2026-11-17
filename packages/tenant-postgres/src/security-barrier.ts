import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { BusinessScope, PermitKind, TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { TransactionQuery } from './tenant-repository.js';
const SAFETY_LOCK = [73002, 1] as const; // 单个foundation控制面schema对应一个installation。
export interface PermitSnapshot { readonly ancestorIds: readonly string[]; readonly grantIds: readonly string[]; readonly treeVersion: number; readonly routeVersion: number | null; }
export type SecurityTarget =
  | { readonly kind: 'TENANT' | 'SUBJECT' | 'SESSION' | 'GRANT'; readonly targetId: string; readonly expectedVersion: number }
  | { readonly kind: 'MEMBERSHIP'; readonly targetId: string; readonly subjectId: string; readonly expectedVersion: number };
export interface EffectReceipt { readonly providerId: string; readonly receiptReference: string; }
export interface EffectLease { readonly effectId: string; readonly signal: AbortSignal; complete(receipt?: EffectReceipt): Promise<void>; fail(receipt?: EffectReceipt): Promise<void>; unknown(receipt?: EffectReceipt): Promise<void>; release(): Promise<void>; }
type AuthorizePermit = (query: TransactionQuery, blockedGrants: readonly string[]) => Promise<PermitSnapshot>;
type AuthorizeChange = (query: TransactionQuery, target: SecurityTarget) => Promise<void>;
interface IntentRow { id: string; kind: SecurityTarget['kind']; target_id: string; subject_id: string | null; expected_version: number; actor_subject_id: string; actor_session_ref: string; state: string; }
const isVersionConflict = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === 'VERSION_CONFLICT';
const isLockTimeout = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03';
const isLastPlatformOwner = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === 'LAST_PLATFORM_OWNER';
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
      effectRegistrationAttempted = true;
      await client.query('INSERT INTO foundation.security_effect(id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,route_version,ancestor_ids,grant_ids,backend_pid,state,provider_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,pg_backend_pid(),$13,$14)', [effectId,actor.subjectId,actor.sessionRef,scope.targetTenantId,scope.resource,scope.action,kind,actor.identityVersion,snapshot.treeVersion,snapshot.routeVersion,snapshot.ancestorIds,snapshot.grantIds,'STARTED',effectProviderId ?? null]);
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
  async prepare(actor: TenantContext, target: SecurityTarget, authorize: AuthorizeChange): Promise<{ id: string }> {
    assertTrustedContext(actor);
    if (!['TENANT','SUBJECT','SESSION','GRANT','MEMBERSHIP'].includes(target.kind) || !target.targetId || !Number.isSafeInteger(target.expectedVersion) || target.expectedVersion < 1 || target.expectedVersion > 2147483647) throw new TenantError('INVALID_INPUT');
    const targetSubjectId = target.kind === 'MEMBERSHIP' ? target.subjectId : null;
    if (target.kind === 'MEMBERSHIP' && (!targetSubjectId || targetSubjectId.length > 128)) throw new TenantError('INVALID_INPUT');
    const client = await this.pool.connect(); let locked = false; let broken = false; let registration = false;
    const onError = (): void => { broken = true; }; client.on('error',onError);
    try {
      await this.lock(client,true); locked = true;
      registration = true; await this.register(client);
      await this.withQuery(client,query => authorize(query,target));
      await this.assertVersion((sql,values) => client.query(sql,values),target);
      const id = randomUUID();
      // 与许可登记共用短事务锁；提交阻断标记后才返回票据。
      await client.query("INSERT INTO foundation.security_intent(id,kind,target_id,subject_id,expected_version,actor_subject_id,actor_session_ref,state) VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING')", [id,target.kind,target.targetId,targetSubjectId,target.expectedVersion,actor.subjectId,actor.sessionRef]);
      await client.query('COMMIT'); registration = false;
      return { id };
    } finally {
      try { if (registration && !broken) await client.query('ROLLBACK'); if (locked && !broken && !this.tainted.has(client)) await this.unlock(client,true); } catch { broken = true; }
      client.removeListener('error',onError); client.release(broken || this.tainted.has(client));
    }
  }
  async finish(actor: TenantContext, intentId: string, authorize: AuthorizeChange, mutate: (query: TransactionQuery, target: SecurityTarget) => Promise<void>): Promise<'PENDING' | 'COMPLETE'> {
    assertTrustedContext(actor);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(intentId)) throw new TenantError('NOT_FOUND');
    const client = await this.pool.connect(); let locked = false; let transaction = false; let broken = false; let failureRecorded = false; let checkingTargetVersion = false;
    const onError = (): void => { broken = true; }; client.on('error',onError);
    try {
      const initial = await client.query<IntentRow>('SELECT * FROM foundation.security_intent WHERE id=$1',[intentId]);
      if (!initial.rows[0]) throw new TenantError('NOT_FOUND');
      if (initial.rows[0].actor_subject_id !== actor.subjectId || initial.rows[0].actor_session_ref !== actor.sessionRef) throw new TenantError('FORBIDDEN');
      try { await this.lock(client,false); locked = true; }
      catch (error) { if (isLockTimeout(error)) return 'PENDING'; throw error; }
      const result = await client.query<IntentRow>('SELECT * FROM foundation.security_intent WHERE id=$1', [intentId]);
      const intent = result.rows[0];
      if (!intent) throw new TenantError('NOT_FOUND');
      if (intent.actor_subject_id !== actor.subjectId || intent.actor_session_ref !== actor.sessionRef) throw new TenantError('FORBIDDEN');
      const target: SecurityTarget = intent.kind === 'MEMBERSHIP'
        ? { kind: intent.kind, targetId: intent.target_id, subjectId: intent.subject_id ?? '', expectedVersion: intent.expected_version }
        : { kind: intent.kind, targetId: intent.target_id, expectedVersion: intent.expected_version };
      await client.query('BEGIN'); transaction = true;
      try { await this.withQuery(client,query => authorize(query,target)); }
      catch (error) {
        await client.query('ROLLBACK'); transaction = false;
        const state = isVersionConflict(error) ? 'CONFLICT' : isLastPlatformOwner(error) ? 'CANCELLED' : 'BLOCKED_AUTH';
        await client.query("UPDATE foundation.security_intent SET state=$2 WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId,state]);
        failureRecorded = true;
        throw error;
      }
      if (intent.state === 'CANCELLED') throw new TenantError('VERSION_CONFLICT');
      if (intent.state === 'COMPLETE') { await client.query('COMMIT'); transaction = false; return 'COMPLETE'; }
      checkingTargetVersion = true;
      await this.assertVersion((sql,values) => client.query(sql,values),target);
      checkingTargetVersion = false;
      const unresolved = await client.query("SELECT 1 FROM foundation.security_effect WHERE state IN ('STARTED','UNKNOWN') AND (($1='TENANT' AND $2=ANY(ancestor_ids)) OR ($1='SUBJECT' AND actor_subject_id=$2) OR ($1='SESSION' AND actor_session_ref=$2) OR ($1='GRANT' AND $2=ANY(grant_ids)) OR ($1='MEMBERSHIP' AND target_tenant_id=$2 AND actor_subject_id=$3)) LIMIT 1", [intent.kind,intent.target_id,intent.subject_id]);
      if (unresolved.rowCount) { await client.query('ROLLBACK'); transaction = false; return 'PENDING'; }
      await this.withQuery(client,query => mutate(query,target));
      await client.query("UPDATE foundation.security_intent SET state='COMPLETE' WHERE id=$1",[intentId]);
      await client.query('COMMIT'); transaction = false;
      return 'COMPLETE';
    } catch (error) {
      if (transaction && !broken) { try { await client.query('ROLLBACK'); transaction = false; } catch { broken = true; } }
      if (!failureRecorded && !broken && isLastPlatformOwner(error)) await client.query("UPDATE foundation.security_intent SET state='CANCELLED' WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId]);
      else if (!failureRecorded && !broken && (isVersionConflict(error) || (checkingTargetVersion && typeof error === 'object' && error !== null && 'code' in error && error.code === 'NOT_FOUND'))) await client.query("UPDATE foundation.security_intent SET state='CONFLICT' WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId]);
      throw error;
    } finally {
      try { if (locked && !broken && !this.tainted.has(client)) await this.unlock(client,false); else if (!broken && !this.tainted.has(client)) await client.query("SELECT set_config('lock_timeout','0',false)"); } catch { broken = true; }
      client.removeListener('error',onError); client.release(broken || this.tainted.has(client));
    }
  }
}
