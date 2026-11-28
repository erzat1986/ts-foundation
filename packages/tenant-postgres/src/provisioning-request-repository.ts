import { TenantError } from '@ts-foundation/tenant-core';
import type { CreateOrReplayProvisioningRequest, ProvisioningRequestOutcome } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';

export class PgProvisioningRequestRepository {
  constructor(private readonly query: TransactionQuery) {}

  async createOrReplay(input: CreateOrReplayProvisioningRequest): Promise<ProvisioningRequestOutcome> {
    const key = input.idempotencyKey;
    const inserted = await this.query('INSERT INTO foundation.idempotency(subject_id,scope,operation,key,input_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING 1',
      [key.subjectId,key.scope,key.operation,key.key,input.inputHash]);
    if (inserted.rowCount !== 1) {
      // READ COMMITTED为下一条SELECT提供新快照，可见竞争事务提交的完整结果。
      const current = await this.query<{ input_hash: string; result_ref: string | null; state: string }>(
        'SELECT input_hash,result_ref,state FROM foundation.idempotency WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4',
        [key.subjectId,key.scope,key.operation,key.key]);
      const row = current.rows[0];
      if (!row || row.input_hash !== input.inputHash) throw new TenantError('IDEMPOTENCY_CONFLICT');
      if (row.result_ref !== null) return { status: 'REPLAYED', workflowId: row.result_ref };
      throw new TenantError('RETRYABLE_CONFLICT');
    }

    const workflow = input.workflow;
    // 只有待开通或失败可重试的有效租户可领取新请求；同key重放已在上方提前返回。
    const tenant = await this.query<{ local_state: string; provisioning_state: string }>(
      'SELECT local_state,provisioning_state FROM foundation.tenant WHERE id=$1 FOR UPDATE', [workflow.tenantId]);
    const tenantState = tenant.rows[0];
    if (!tenantState) throw new TenantError('NOT_FOUND');
    if (!['ACTIVE', 'INACTIVE'].includes(tenantState.local_state)
      || !['PENDING', 'FAILED'].includes(tenantState.provisioning_state)) throw new TenantError('CONFLICT');
    const currentPlan = await this.query<{ version: number | string }>(
      'SELECT version FROM foundation.provisioning_plan_current WHERE tenant_id=$1 FOR UPDATE', [workflow.tenantId]);
    if (Number(currentPlan.rows[0]?.version) !== workflow.planVersion) throw new TenantError('VERSION_CONFLICT');
    await this.query("UPDATE foundation.tenant SET provisioning_state='PROVISIONING',version=version+1 WHERE id=$1",
      [workflow.tenantId]);
    await this.query('INSERT INTO foundation.workflow(id,tenant_id,type,plan_version,initiator_subject_id,authorized_subject_id,handoff_version,request_id) VALUES($1,$2,$3,$4,$5,$5,0,$6)',
      [workflow.id,workflow.tenantId,workflow.type,workflow.planVersion,workflow.initiatorSubjectId,input.audit.requestId]);
    const audit = input.audit;
    await this.query('INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [audit.eventId,audit.aggregateId,audit.aggregateVersion,audit.actorId,audit.action,audit.requestId,audit.occurredAt]);
    const completed = await this.query("UPDATE foundation.idempotency SET state='COMPLETE',result_ref=$5 WHERE subject_id=$1 AND scope=$2 AND operation=$3 AND key=$4 AND input_hash=$6 AND state='PENDING'",
      [key.subjectId,key.scope,key.operation,key.key,workflow.id,input.inputHash]);
    if (completed.rowCount !== 1) throw new TenantError('IDEMPOTENCY_CONFLICT');
    return { status: 'CREATED', workflowId: workflow.id };
  }
}
