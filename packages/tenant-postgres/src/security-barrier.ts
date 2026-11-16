import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { BusinessScope, PermitKind, TenantContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { TransactionQuery } from './tenant-repository.js';
const SAFETY_LOCK = [73002, 1] as const; // 单个foundation控制面schema对应一个installation。
export interface PermitSnapshot { readonly ancestorIds: readonly string[]; readonly grantIds: readonly string[]; readonly treeVersion: number; readonly routeVersion: number | null; }
export interface SecurityTarget { readonly kind: 'TENANT' | 'SUBJECT' | 'SESSION' | 'GRANT'; readonly targetId: string; readonly expectedVersion: number; }
export interface EffectLease { readonly effectId: string; readonly signal: AbortSignal; complete(): Promise<void>; unknown(): Promise<void>; release(): Promise<void>; }
type AuthorizePermit = (query: TransactionQuery, blockedGrants: readonly string[]) => Promise<PermitSnapshot>;
type AuthorizeChange = (query: TransactionQuery, target: SecurityTarget) => Promise<void>;
interface IntentRow { id: string; kind: SecurityTarget['kind']; target_id: string; expected_version: number; actor_subject_id: string; actor_session_ref: string; state: string; }
const isVersionConflict = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === 'VERSION_CONFLICT';
const isLockTimeout = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03';

// 屏障原语本身不代替身份、grant、路由判定；调用方须提供事务内的资格校验。
export class PgSecurityBarrier {
  private readonly lockTimeoutMs: number;
  constructor(private readonly pool: Pool, options: { lockTimeoutMs?: number } = {}) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
    if (!Number.isSafeInteger(this.lockTimeoutMs) || this.lockTimeoutMs < 1) throw new TenantError('INVALID_INPUT');
  }
  private async lock(client: PoolClient, shared: boolean): Promise<void> {
    await client.query("SELECT set_config('lock_timeout',$1,false)", [`${this.lockTimeoutMs}ms`]);
    await client.query(shared ? 'SELECT pg_advisory_lock_shared($1,$2)' : 'SELECT pg_advisory_lock($1,$2)', [...SAFETY_LOCK]);
    await client.query("SELECT set_config('lock_timeout','0',false)");
  }
  private async unlock(client: PoolClient, shared: boolean): Promise<void> {
    await client.query(shared ? 'SELECT pg_advisory_unlock_shared($1,$2)' : 'SELECT pg_advisory_unlock($1,$2)', [...SAFETY_LOCK]);
    await client.query("SELECT set_config('lock_timeout','0',false)");
  }
  async acquire(actor: TenantContext, scope: BusinessScope, kind: PermitKind, authorize: AuthorizePermit): Promise<EffectLease> {
    assertTrustedContext(actor);
    const client = await this.pool.connect();
    const controller = new AbortController();
    let released = false; let locked = false; let terminal = false; let unknownOutcome = false;
    const releaseClient = (broken = false): void => { if (!released) { released = true; client.release(broken); } };
    const onError = (): void => { controller.abort(new TenantError('UNKNOWN_EFFECT')); releaseClient(true); };
    client.on('error', onError);
    const effectId = randomUUID();
    try {
      await this.lock(client, true); locked = true;
      const pending = await client.query<IntentRow>("SELECT * FROM foundation.security_intent WHERE state NOT IN ('COMPLETE','CANCELLED')");
      const blockedGrants = pending.rows.filter(i => i.kind === 'GRANT').map(i => i.target_id);
      const query: TransactionQuery = (sql,values) => client.query(sql,values);
      const snapshot = await authorize(query,blockedGrants);
      if (!snapshot.ancestorIds.includes(scope.targetTenantId) || snapshot.ancestorIds.length > 64 || new Set(snapshot.ancestorIds).size !== snapshot.ancestorIds.length) throw new TenantError('INVALID_TREE');
      if (snapshot.grantIds.some(id => blockedGrants.includes(id))) throw new TenantError('SECURITY_PENDING');
      if (pending.rows.some(i => (i.kind === 'TENANT' && snapshot.ancestorIds.includes(i.target_id)) || (i.kind === 'SUBJECT' && i.target_id === actor.subjectId) || (i.kind === 'SESSION' && i.target_id === actor.sessionRef))) throw new TenantError('SECURITY_PENDING');
      const freeze = await client.query<{ mode: string }>('SELECT mode FROM foundation.security_freeze WHERE tenant_id=ANY($1::text[])', [snapshot.ancestorIds]);
      if (freeze.rows.some(f => f.mode === 'ALL_FROZEN' || kind !== 'READ')) throw new TenantError('TENANT_FROZEN');
      await client.query('INSERT INTO foundation.security_effect(id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,route_version,ancestor_ids,grant_ids,backend_pid,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,pg_backend_pid(),$13)', [effectId,actor.subjectId,actor.sessionRef,scope.targetTenantId,scope.resource,scope.action,kind,actor.identityVersion,snapshot.treeVersion,snapshot.routeVersion,snapshot.ancestorIds,snapshot.grantIds,'STARTED']);
      return {
        effectId, signal: controller.signal,
        complete: async () => {
          if (controller.signal.aborted || unknownOutcome || released) throw new TenantError('UNKNOWN_EFFECT');
          const done = await client.query("UPDATE foundation.security_effect SET state='SUCCEEDED' WHERE id=$1 AND state='STARTED'", [effectId]);
          if (done.rowCount !== 1) throw new TenantError('UNKNOWN_EFFECT');
          terminal = true;
        },
        unknown: async () => {
          const sql = "UPDATE foundation.security_effect SET state='UNKNOWN' WHERE id=$1 AND state='STARTED'";
          if (released) await this.pool.query(sql,[effectId]); else await client.query(sql,[effectId]);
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
      try { if (locked && !released) await this.unlock(client,true); }
      catch { releaseClient(true); }
      finally { client.removeListener('error',onError); releaseClient(); }
      throw error;
    }
  }
  async prepare(actor: TenantContext, target: SecurityTarget, authorize: AuthorizeChange): Promise<{ id: string }> {
    assertTrustedContext(actor);
    if (!target.targetId || !Number.isSafeInteger(target.expectedVersion) || target.expectedVersion < 1) throw new TenantError('INVALID_INPUT');
    const client = await this.pool.connect(); let locked = false; let broken = false;
    const onError = (): void => { broken = true; }; client.on('error',onError);
    try {
      await this.lock(client,true); locked = true;
      await authorize((sql,values) => client.query(sql,values), target);
      const id = randomUUID();
      // 单条INSERT自动提交后才返回票据；不能先返回202再异步写阻断标记。
      await client.query("INSERT INTO foundation.security_intent(id,kind,target_id,expected_version,actor_subject_id,actor_session_ref,state) VALUES($1,$2,$3,$4,$5,$6,'PENDING')", [id,target.kind,target.targetId,target.expectedVersion,actor.subjectId,actor.sessionRef]);
      return { id };
    } finally {
      try { if (locked && !broken) await this.unlock(client,true); } catch { broken = true; }
      client.removeListener('error',onError); client.release(broken);
    }
  }
  async finish(actor: TenantContext, intentId: string, authorize: AuthorizeChange, mutate: (query: TransactionQuery, target: SecurityTarget) => Promise<void>): Promise<'PENDING' | 'COMPLETE'> {
    assertTrustedContext(actor);
    const client = await this.pool.connect(); let locked = false; let transaction = false; let broken = false; let failureRecorded = false;
    const onError = (): void => { broken = true; }; client.on('error',onError);
    try {
      try { await this.lock(client,false); locked = true; }
      catch (error) { if (isLockTimeout(error)) return 'PENDING'; throw error; }
      const result = await client.query<IntentRow>('SELECT * FROM foundation.security_intent WHERE id=$1', [intentId]);
      const intent = result.rows[0];
      if (!intent) throw new TenantError('NOT_FOUND');
      if (intent.actor_subject_id !== actor.subjectId || intent.actor_session_ref !== actor.sessionRef) throw new TenantError('FORBIDDEN');
      const target: SecurityTarget = { kind: intent.kind, targetId: intent.target_id, expectedVersion: intent.expected_version };
      await client.query('BEGIN'); transaction = true;
      try { await authorize((sql,values) => client.query(sql,values), target); }
      catch (error) {
        await client.query('ROLLBACK'); transaction = false;
        await client.query("UPDATE foundation.security_intent SET state=$2 WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId,isVersionConflict(error) ? 'CONFLICT' : 'BLOCKED_AUTH']);
        failureRecorded = true;
        throw error;
      }
      if (intent.state === 'CANCELLED') throw new TenantError('VERSION_CONFLICT');
      if (intent.state === 'COMPLETE') { await client.query('COMMIT'); transaction = false; return 'COMPLETE'; }
      const unresolved = await client.query("SELECT 1 FROM foundation.security_effect WHERE state IN ('STARTED','UNKNOWN') AND (($1='TENANT' AND $2=ANY(ancestor_ids)) OR ($1='SUBJECT' AND actor_subject_id=$2) OR ($1='SESSION' AND actor_session_ref=$2) OR ($1='GRANT' AND $2=ANY(grant_ids))) LIMIT 1", [intent.kind,intent.target_id]);
      if (unresolved.rowCount) { await client.query('ROLLBACK'); transaction = false; return 'PENDING'; }
      await mutate((sql,values) => client.query(sql,values), target);
      await client.query("UPDATE foundation.security_intent SET state='COMPLETE' WHERE id=$1",[intentId]);
      await client.query('COMMIT'); transaction = false;
      return 'COMPLETE';
    } catch (error) {
      if (transaction && !broken) { try { await client.query('ROLLBACK'); transaction = false; } catch { broken = true; } }
      if (!failureRecorded && !broken && isVersionConflict(error)) await client.query("UPDATE foundation.security_intent SET state='CONFLICT' WHERE id=$1 AND state NOT IN ('COMPLETE','CANCELLED')",[intentId]);
      throw error;
    } finally {
      try { if (locked && !broken) await this.unlock(client,false); else if (!broken) await client.query("SELECT set_config('lock_timeout','0',false)"); } catch { broken = true; }
      client.removeListener('error',onError); client.release(broken);
    }
  }
}
