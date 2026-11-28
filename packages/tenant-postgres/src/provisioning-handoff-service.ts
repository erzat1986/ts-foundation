import { randomUUID } from 'node:crypto';
import { TenantError } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator, TenantContext } from '@ts-foundation/tenant-core';
import { assertTrustedContext, isIdentifier } from '@ts-foundation/tenant-runtime-node';
import type { Pool, QueryResultRow } from 'pg';
import { PgManagementPolicy } from './management-policy.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { PgTenantRepository, type TransactionQuery } from './tenant-repository.js';
import { insertValidatedOutbox } from './outbox-event-writer.js';

export interface ProvisioningHandoffResult {
  readonly status: 'HANDED_OFF' | 'REPLAYED';
  readonly authorizedSubjectId: string;
  readonly handoffVersion: number;
}

interface HandoffRow extends QueryResultRow {
  tenant_id: string;
  type: string;
  state: string;
  owner: string | null;
  lease_until: Date | string | null;
  lease_valid: boolean | null;
  authorized_subject_id: string | null;
  handoff_version: string | number;
}

/** Performs a fixed, audited transfer of the subject authorized to resume provisioning. */
export class PgProvisioningHandoffService {
  private readonly barrier: PgSecurityBarrier;
  private readonly identityRevalidator: IdentityRevalidator | undefined;

  constructor(pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    this.barrier = new PgSecurityBarrier(pool, options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs });
    this.identityRevalidator = options.identityRevalidator;
  }

  async handoff(actor: TenantContext, workflowId: string, successorSubjectId: string): Promise<ProvisioningHandoffResult> {
    assertTrustedContext(actor);
    if (!isIdentifier(workflowId) || !isOpaqueSubjectId(successorSubjectId)) throw new TenantError('INVALID_INPUT');
    return this.barrier.withExclusiveTransaction(async query => {
      const candidate = await query<{ tenant_id: string }>('SELECT tenant_id FROM foundation.workflow WHERE id=$1', [workflowId]);
      const tenantId = candidate.rows[0]?.tenant_id;
      if (!tenantId) throw new TenantError('NOT_FOUND');

      // 遵循控制面锁序：安全屏障、租户树、祖先租户行、workflow 行。
      const tenants = new PgTenantRepository(query);
      await tenants.lockTree();
      const lockedTenants = await query<{ id: string }>(`SELECT t.id FROM foundation.tenant t
        JOIN foundation.tenant_closure c ON c.ancestor_id=t.id
        WHERE c.descendant_id=$1 ORDER BY t.id FOR UPDATE OF t`, [tenantId]);
      if (!lockedTenants.rows.some(row => row.id === tenantId)) throw new TenantError('NOT_FOUND');

      const workflow = (await query<HandoffRow>(`SELECT tenant_id,type,state,owner,lease_until,
        lease_until>clock_timestamp() AS lease_valid,authorized_subject_id,handoff_version
        FROM foundation.workflow WHERE id=$1 FOR UPDATE`, [workflowId])).rows[0];
      if (!workflow || workflow.tenant_id !== tenantId || workflow.type !== 'PROVISION') throw new TenantError('NOT_FOUND');
      if (!['PENDING', 'RUNNING', 'BLOCKED_AUTH'].includes(workflow.state)) throw new TenantError('CONFLICT');
      if (workflow.state === 'RUNNING' && workflow.lease_valid === true) throw new TenantError('CONFLICT');
      if (workflow.state !== 'RUNNING' && (workflow.owner !== null || workflow.lease_until !== null)) throw new TenantError('CONFLICT');
      if (workflow.state === 'RUNNING' && (workflow.owner === null || workflow.lease_until === null)) throw new TenantError('CONFLICT');

      await new PgManagementPolicy(query, this.identityRevalidator).checkManagement(actor, tenantId, 'tenant:provision');
      await this.assertEligibleSuccessor(query, successorSubjectId, tenantId);

      const currentSubject = workflow.authorized_subject_id;
      if (successorSubjectId === currentSubject) {
        if (workflow.state === 'BLOCKED_AUTH') throw new TenantError('CONFLICT');
        return { status: 'REPLAYED', authorizedSubjectId: successorSubjectId, handoffVersion: Number(workflow.handoff_version) };
      }

      const nextVersion = Number(workflow.handoff_version) + 1;
      // audit.aggregate_version是PostgreSQL integer，handoff事件版本必须可无损写入。
      if (!Number.isSafeInteger(nextVersion) || nextVersion > 2_147_483_647) throw new TenantError('CONFLICT');
      const aggregateVersionRow = await query<{ aggregate_version: string | number }>(
        'SELECT (COALESCE(MAX(aggregate_version),0)::bigint+1)::text AS aggregate_version FROM foundation.audit WHERE aggregate_id=$1', [workflowId]);
      const aggregateVersion = Number(aggregateVersionRow.rows[0]?.aggregate_version);
      if (!Number.isSafeInteger(aggregateVersion) || aggregateVersion < 1 || aggregateVersion > 2_147_483_647) throw new TenantError('CONFLICT');
      const updated = await query(`UPDATE foundation.workflow SET authorized_subject_id=$2,handoff_version=$3,
        state='PENDING',owner=NULL,lease_until=NULL WHERE id=$1`, [workflowId,successorSubjectId,nextVersion]);
      if (updated.rowCount !== 1) throw new TenantError('CONFLICT');

      const eventId = randomUUID();
      await query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
        VALUES($1,$2,$3,$4,'tenant.provision.handoff',$1,clock_timestamp())`, [eventId,workflowId,aggregateVersion,actor.subjectId]);
      await insertValidatedOutbox(query,{ eventId,aggregateId:workflowId,aggregateVersion,type:'tenant.provision.handed_off',
        payload:{ workflowId,tenantId,authorizedSubjectId:successorSubjectId,handoffVersion:nextVersion },occurredAt:new Date().toISOString() });
      return { status: 'HANDED_OFF', authorizedSubjectId: successorSubjectId, handoffVersion: nextVersion };
    });
  }

  private async assertEligibleSuccessor(query: TransactionQuery, subjectId: string, tenantId: string): Promise<void> {
    const subject = await query<{ eligible: number }>(`SELECT 1 AS eligible FROM foundation.identity_subject i
      WHERE i.id=$1 AND i.enabled AND EXISTS (
        SELECT 1 FROM foundation.administrator a WHERE a.subject_id=i.id AND a.state='ACTIVE'
          AND (a.actions @> ARRAY['tenant:provision']::text[] OR a.actions @> ARRAY['*']::text[])
          AND (a.scope_type='PLATFORM' OR (a.scope_type='SUBTREE' AND EXISTS (
            SELECT 1 FROM foundation.tenant_closure c WHERE c.ancestor_id=a.scope_tenant_id AND c.descendant_id=$2
          )))
      ) LIMIT 1`, [subjectId,tenantId]);
    if (subject.rowCount !== 1) throw new TenantError('FORBIDDEN');
  }
}

// 身份提供方的 subject ID 是不透明值；仅约束非空和存储长度，不重写原值。
function isOpaqueSubjectId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim().length > 0;
}
