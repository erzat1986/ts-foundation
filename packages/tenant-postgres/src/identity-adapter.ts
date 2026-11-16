import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { IdentityAdapter, VerifiedIdentity } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import { PgUnitOfWork } from './uow.js';
export class PgSessionIdentityAdapter implements IdentityAdapter {
  constructor(private readonly pool: Pool) {}
  // 宿主在可信身份认证成功后使用；这些方法不直接暴露为HTTP注册/登录端点。
  async registerSubject(subjectId: string): Promise<void> {
    if (!subjectId || subjectId.length > 128) throw new TenantError('INVALID_INPUT');
    await this.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1) ON CONFLICT DO NOTHING', [subjectId]);
  }
  async issueSession(subjectId: string, ttlMs: number): Promise<string> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000) throw new TenantError('INVALID_INPUT');
    const token = randomBytes(32).toString('base64url');
    const result = await this.pool.query("INSERT INTO foundation.identity_session(subject_id,token_hash,expires_at,session_version) SELECT id,$2,clock_timestamp()+$3*interval '1 millisecond',session_version FROM foundation.identity_subject WHERE id=$1 AND enabled", [subjectId,createHash('sha256').update(token).digest('hex'),ttlMs]);
    if (result.rowCount !== 1) throw new TenantError('UNAUTHENTICATED');
    return token;
  }
  async verify(credential: unknown): Promise<VerifiedIdentity> {
    if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new TenantError('UNAUTHENTICATED');
    const result = await this.pool.query<VerifiedIdentity>('SELECT i.id AS "subjectId",s.id::text AS "sessionRef",i.session_version AS "identityVersion",clock_timestamp()::text AS "verifiedAt" FROM foundation.identity_session s JOIN foundation.identity_subject i ON i.id=s.subject_id WHERE s.token_hash=$1 AND i.enabled AND s.session_version=i.session_version AND s.expires_at>clock_timestamp()', [createHash('sha256').update(credential).digest('hex')]);
    const identity = result.rows[0];
    if (!identity) throw new TenantError('UNAUTHENTICATED');
    return identity;
  }
  // 由宿主维护任务周期调用；每批有界，过期记录不参与认证。
  async pruneExpiredSessions(limit = 1000): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new TenantError('INVALID_INPUT');
    const deleted = await this.pool.query('WITH expired AS (SELECT id FROM foundation.identity_session WHERE expires_at<=clock_timestamp() ORDER BY expires_at,id LIMIT $1 FOR UPDATE SKIP LOCKED) DELETE FROM foundation.identity_session s USING expired e WHERE s.id=e.id', [limit]);
    return deleted.rowCount ?? 0;
  }
  async disableSubject(subjectId: string): Promise<void> {
    await new PgUnitOfWork(this.pool).transaction(tx => tx.identities.disableSubject(subjectId));
  }
}
