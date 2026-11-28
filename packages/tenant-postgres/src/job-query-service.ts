import { TenantError } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator, TenantContext } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { Pool, QueryResultRow } from 'pg';
import { PgManagementPolicy } from './management-policy.js';

export type TenantJobState = 'PENDING' | 'RUNNING' | 'BLOCKED_AUTH' | 'CONFLICT' | 'UNKNOWN' | 'FAILED' | 'COMPLETED';
export interface TenantJobResult {
  readonly id: string;
  readonly state: TenantJobState;
  readonly version: number;
  readonly requestId: string;
  readonly attempt?: number;
  readonly step?: string;
  readonly type?: string;
  readonly tenantId?: string;
}

interface WorkflowRow extends QueryResultRow {
  id: string; tenant_id: string; type: string; state: string; step: string; attempt: number | string;
  version: number | string; request_id: string | null;
}
interface IntentRow extends QueryResultRow {
  id: string; kind: string; operation: string | null; state: string; version: number | string;
  request_id: string | null; tenant_id: string | null;
}
interface IsolationMigrationJobRow extends QueryResultRow {
  id: string; tenant_id: string; state: string; attempt: number | string;
  version: number | string; request_id: string;
}

/** Tenant-scoped read model for the asynchronous jobs returned by tenant APIs. */
export class PgTenantJobQueryService {
  constructor(private readonly pool: Pool, private readonly options: { readonly identityRevalidator?: IdentityRevalidator } = {}) {
    if (!pool || typeof pool.connect !== 'function') throw new TenantError('INVALID_INPUT');
  }

  async get(actor: TenantContext, jobId: string): Promise<TenantJobResult> {
    assertTrustedContext(actor);
    if (!validIdentifier(jobId)) throw new TenantError('INVALID_INPUT');
    const client = await this.pool.connect();
    let inTransaction = false;
    try {
      // 授权检查会持有 SELECT FOR SHARE，事务必须允许行锁并保持到结果读取完成。
      await client.query('BEGIN');
      inTransaction = true;
      // 请求事务把不可变request_id直接存于workflow，不按相近时间猜测审计事件归属。
      const workflowResult = await client.query<WorkflowRow>(`SELECT w.id,w.tenant_id,w.type,w.state,w.step,w.attempt,w.version,w.request_id
        FROM foundation.workflow w WHERE w.id=$1`, [jobId]);
      let source: { readonly kind: 'workflow'; readonly row: WorkflowRow }
        | { readonly kind: 'migration'; readonly row: IsolationMigrationJobRow }
        | { readonly kind: 'intent'; readonly row: IntentRow };
      if (workflowResult.rows[0]) {
        source = { kind: 'workflow', row: workflowResult.rows[0] };
      } else {
        const migrationResult = await client.query<IsolationMigrationJobRow>(`SELECT id,tenant_id,state,attempt,version,request_id
          FROM foundation.isolation_migration WHERE id=$1`, [jobId]);
        if (migrationResult.rows[0]) {
          source = { kind:'migration',row:migrationResult.rows[0] };
        } else {
          const intentResult = await client.query<IntentRow>(`SELECT i.id,i.kind,i.operation,i.state,i.version,
            COALESCE(i.request_id,(SELECT p.execution_request_id FROM foundation.tenant_move_preview p WHERE p.intent_id=i.id)) AS request_id,
            CASE WHEN i.kind IN ('MEMBERSHIP','TENANT') THEN i.target_id
                 WHEN i.kind='GRANT' THEN g.target_tenant_id ELSE NULL END AS tenant_id
          FROM foundation.security_intent i
          LEFT JOIN foundation.access_grant g ON i.kind='GRANT' AND g.id=i.target_id
          WHERE i.id=$1`, [jobId]);
          const row = intentResult.rows[0];
          if (!row || !row.tenant_id) throw new TenantError('NOT_FOUND');
          source = { kind: 'intent', row };
        }
      }
      const tenantId = requiredText(source.row.tenant_id);
      await new PgManagementPolicy(client.query.bind(client), this.options.identityRevalidator).checkManagement(actor, tenantId, 'tenant:read');
      let result: TenantJobResult;
      if (source.kind === 'workflow') {
        result = Object.freeze({ id: source.row.id, state: mapJobState(source.row.state), version: positiveInteger(source.row.version),
          requestId: requiredRequestId(source.row.request_id), attempt: nonnegativeInteger(source.row.attempt),
          step: requiredText(source.row.step), type: requiredText(source.row.type), tenantId });
      } else if (source.kind === 'migration') {
        result = Object.freeze({ id: source.row.id, state: mapMigrationJobState(source.row.state), version: positiveInteger(source.row.version),
          requestId: requiredRequestId(source.row.request_id), attempt: nonnegativeInteger(source.row.attempt),
          step: requiredText(source.row.state), type: 'ISOLATION_MIGRATION', tenantId });
      } else {
        let step: string | undefined;
        if (source.row.kind === 'MEMBERSHIP' || source.row.kind === 'GRANT') step = 'WAIT_FOR_PERMIT_DRAIN';
        else if (source.row.operation === 'SUBTREE_MOVE') step = 'SECURITY_DRAIN';
        let type: string;
        if (source.row.kind === 'GRANT') type = source.row.operation === 'GRANT_PATCH' ? 'GRANT_UPDATE' : 'GRANT_REVOKE';
        else if (source.row.kind === 'MEMBERSHIP') type = source.row.operation === 'MEMBERSHIP_PATCH' ? 'MEMBERSHIP_UPDATE' : 'MEMBERSHIP_REVOKE';
        else if (source.row.operation === 'SUBTREE_MOVE') type = 'TENANT_MOVE';
        else type = source.row.operation ?? source.row.kind;
        result = Object.freeze({ id: source.row.id, state: mapJobState(source.row.state), version: positiveInteger(source.row.version),
          requestId: requiredRequestId(source.row.request_id), ...(step ? { step } : {}), type, tenantId });
      }
      await client.query('COMMIT');
      inTransaction = false;
      return result;
    } catch (error) {
      if (inTransaction) {
        try { await client.query('ROLLBACK'); } catch { /* keep the original query or authorization error */ }
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapJobState(state: string): TenantJobState {
  if (state === 'COMPLETE' || state === 'COMPLETED') return 'COMPLETED';
  if (state === 'CANCELLED') return 'FAILED';
  if (['PENDING','RUNNING','BLOCKED_AUTH','CONFLICT','UNKNOWN','FAILED'].includes(state)) return state as TenantJobState;
  throw new TenantError('CONFLICT');
}
export function mapMigrationJobState(state: string): TenantJobState {
  if (state === 'REQUESTED') return 'PENDING';
  if (state === 'COMPLETE' || state === 'ROLLED_BACK') return 'COMPLETED';
  if (state === 'BLOCKED_AUTH' || state === 'UNKNOWN' || state === 'FAILED') return state;
  if (['WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED','VERIFYING_TARGET','UNFREEZING',
    'ROLLBACK_COPYING','ROLLBACK_VERIFYING','ROLLBACK_RESTORING'].includes(state)) return 'RUNNING';
  throw new TenantError('CONFLICT');
}
function positiveInteger(value: number | string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new TenantError('CONFLICT');
  return parsed;
}
function nonnegativeInteger(value: number | string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TenantError('CONFLICT');
  return parsed;
}
function requiredRequestId(value: string | null): string {
  if (!validIdentifier(value)) throw new TenantError('CONFLICT');
  return value;
}
function requiredText(value: string | null): string {
  if (typeof value !== 'string' || value.length === 0) throw new TenantError('CONFLICT');
  return value;
}
function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
}
