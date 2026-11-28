import { createHash, randomUUID } from 'node:crypto';
import { TenantError } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator, OpaqueSecretRef, TenantContext, TenantPurgeDataTarget, TenantPurgeExecutionRepository, TenantPurgeLease, TenantPurgeSecretTarget, TenantPurgeStepReceipt, TenantPurgeWorkflow } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { Pool } from 'pg';
import { PgManagementPolicy } from './management-policy.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { PgTenantLifecycleRepository } from './tenant-lifecycle-repository.js';
import { PgTenantRepository, type TransactionQuery } from './tenant-repository.js';
import { insertValidatedOutbox } from './outbox-event-writer.js';

type ReceiptRow = { workflow_id: string; step_key: string; operation_key: string; provider_id: string; status: TenantPurgeStepReceipt['status']; receipt_reference: string | null; version: number | string };

/** 固定PURGE worker持久化端口；不含任意SQL或物理资源删除能力。 */
export class PgTenantPurgeWorkflowRepository implements TenantPurgeExecutionRepository {
  private readonly barrier: PgSecurityBarrier;
  constructor(private readonly pool: Pool, private readonly identityRevalidator?: IdentityRevalidator) {
    this.barrier = new PgSecurityBarrier(pool);
  }

  async claim(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null> {
    assertTrustedContext(actor);
    if (!isId(workflowId) || !isId(owner) || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) throw new TenantError('INVALID_LEASE');
    return this.barrier.withExclusiveTransaction(async query => {
      const candidate = await query<{ tenant_id: string }>('SELECT tenant_id FROM foundation.tenant_purge_workflow WHERE workflow_id=$1', [workflowId]);
      const tenantId = candidate.rows[0]?.tenant_id;
      if (!tenantId) throw new TenantError('NOT_FOUND');
      await new PgTenantRepository(query).lockTree();
      await this.lockTenant(query, tenantId);
      await new PgManagementPolicy(query, this.identityRevalidator).checkManagement(actor, tenantId, 'tenant:purge');
      const row = (await query<{ state: string; authorized_subject_id: string; attempt: number; owner: string | null; lease_valid: boolean | null }>(
        `SELECT p.state,p.authorized_subject_id,p.attempt,p.owner,p.lease_until>clock_timestamp() AS lease_valid
         FROM foundation.tenant_purge_workflow p JOIN foundation.workflow w ON w.id=p.workflow_id
         WHERE p.workflow_id=$1 AND w.type='TENANT_PURGE' FOR UPDATE OF p,w`, [workflowId])).rows[0];
      if (!row) throw new TenantError('NOT_FOUND');
      if (row.authorized_subject_id !== actor.subjectId) throw new TenantError('FORBIDDEN');
      if (row.state === 'COMPLETE') throw new TenantError('CONFLICT');
      if (row.state !== 'RUNNING') throw new TenantError('CONFLICT');
      if (row.lease_valid) return row.owner === owner ? { id: workflowId, owner, attempt: row.attempt } : null;
      if (!Number.isSafeInteger(row.attempt) || row.attempt >= 2_147_483_647) throw new TenantError('CONFLICT');
      const claimed = await query<{ attempt: number }>(`UPDATE foundation.tenant_purge_workflow SET owner=$2,attempt=attempt+1,
        lease_until=clock_timestamp()+$3*interval '1 millisecond',version=version+1,updated_at=clock_timestamp()
        WHERE workflow_id=$1 AND state='RUNNING' AND (lease_until IS NULL OR lease_until<=clock_timestamp()) RETURNING attempt`, [workflowId,owner,leaseMs]);
      const attempt = claimed.rows[0]?.attempt;
      if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt)) return null;
      const base = await query(`UPDATE foundation.workflow SET owner=$2,attempt=$3,lease_until=clock_timestamp()+$4*interval '1 millisecond',state='RUNNING'
        WHERE id=$1 AND authorized_subject_id=$5 AND type='TENANT_PURGE'`, [workflowId,owner,attempt,leaseMs,actor.subjectId]);
      if (base.rowCount !== 1) throw new TenantError('CONFLICT');
      return { id: workflowId, owner, attempt };
    });
  }

  resumeUnknown(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null> {
    return this.recover(actor,workflowId,owner,leaseMs,'UNKNOWN');
  }
  retryFailed(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null> {
    return this.recover(actor,workflowId,owner,leaseMs,'FAILED');
  }
  resumeBlockedAuth(actor: TenantContext, workflowId: string, owner: string, leaseMs: number): Promise<TenantPurgeLease | null> {
    return this.recover(actor,workflowId,owner,leaseMs,'BLOCKED_AUTH');
  }

  private async recover(actor: TenantContext, workflowId: string, owner: string, leaseMs: number,
    from: 'UNKNOWN' | 'FAILED' | 'BLOCKED_AUTH'): Promise<TenantPurgeLease | null> {
    assertTrustedContext(actor);
    if (!isId(workflowId) || !isId(owner) || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) throw new TenantError('INVALID_LEASE');
    return this.barrier.withExclusiveTransaction(async query => {
      const candidate = await query<{ tenant_id: string }>('SELECT tenant_id FROM foundation.tenant_purge_workflow WHERE workflow_id=$1',[workflowId]);
      const tenantId = candidate.rows[0]?.tenant_id;
      if (!tenantId) throw new TenantError('NOT_FOUND');
      await new PgTenantRepository(query).lockTree();
      await this.lockTenant(query,tenantId);
      await new PgManagementPolicy(query,this.identityRevalidator).checkManagement(actor,tenantId,'tenant:purge');
      const row = (await query<{ tenant_id: string; expected_tenant_version: number; state: string; step: TenantPurgeWorkflow['step'];
        resume_step: TenantPurgeWorkflow['step'] | null; attempt: number; authorized_subject_id: string; version: number | string }>(
        'SELECT tenant_id,expected_tenant_version,state,step,resume_step,attempt,authorized_subject_id,version FROM foundation.tenant_purge_workflow WHERE workflow_id=$1 FOR UPDATE',[workflowId])).rows[0];
      if (!row || row.state !== from || !row.resume_step) throw new TenantError('CONFLICT');
      if (row.authorized_subject_id !== actor.subjectId) throw new TenantError('FORBIDDEN');
      if (!Number.isSafeInteger(row.attempt) || row.attempt >= 2_147_483_647) throw new TenantError('CONFLICT');
      const workflow = await new PgTenantLifecycleRepository(query).getWorkflow(workflowId);
      if (!workflow) throw new TenantError('NOT_FOUND');
      const stepKey = from === 'BLOCKED_AUTH' ? null : currentEffectStepKey(workflow);
      if (stepKey) {
        const receipt = (await query<{ status: string }>('SELECT status FROM foundation.tenant_purge_step_receipt WHERE workflow_id=$1 AND step_key=$2 FOR UPDATE',[workflowId,stepKey])).rows[0];
        const expected = from === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED_NO_EFFECT';
        if (!receipt || receipt.status !== expected) throw new TenantError('CONFLICT');
        if (from === 'FAILED') {
          const retryOperationKey = `tenant-purge-retry:${workflowId}:${row.attempt + 1}`;
          if (retryOperationKey.length > 240) throw new TenantError('CONFLICT');
          await query(`UPDATE foundation.tenant_purge_step_receipt SET operation_key=$3,status='PENDING',version=version+1,updated_at=clock_timestamp()
            WHERE workflow_id=$1 AND step_key=$2 AND status='FAILED_NO_EFFECT'`,[workflowId,stepKey,retryOperationKey]);
        }
      }
      const nextStep = row.resume_step;
      const claimed = await query<{ attempt: number }>(`UPDATE foundation.tenant_purge_workflow SET state='RUNNING',step=$2,resume_step=NULL,
        owner=$3,attempt=attempt+1,lease_until=clock_timestamp()+$4*interval '1 millisecond',version=version+1,updated_at=clock_timestamp()
        WHERE workflow_id=$1 AND state=$5 RETURNING attempt`,[workflowId,nextStep,owner,leaseMs,from]);
      const attempt = claimed.rows[0]?.attempt;
      if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt)) throw new TenantError('CONFLICT');
      const base = await query(`UPDATE foundation.workflow SET state='RUNNING',step=$2,owner=$3,attempt=$4,
        lease_until=clock_timestamp()+$5*interval '1 millisecond' WHERE id=$1 AND type='TENANT_PURGE' AND authorized_subject_id=$6`,
      [workflowId,nextStep,owner,attempt,leaseMs,actor.subjectId]);
      if (base.rowCount !== 1) throw new TenantError('CONFLICT');
      await appendPurgeEvent(query,workflowId,row.tenant_id,actor.subjectId,row.expected_tenant_version+1,'tenant.purge.recovered',
        { tenantId:row.tenant_id, workflowId, from, step:nextStep, attempt });
      return { id: workflowId, owner, attempt };
    });
  }

  async loadForExecution(actor: TenantContext, lease: TenantPurgeLease): Promise<TenantPurgeWorkflow> {
    return this.withLease(actor, lease, async (query, workflowId) => {
      const workflow = await new PgTenantLifecycleRepository(query).getWorkflow(workflowId);
      if (!workflow) throw new TenantError('NOT_FOUND');
      return workflow;
    });
  }

  async getDataCleanupTarget(actor: TenantContext, lease: TenantPurgeLease): Promise<TenantPurgeDataTarget> {
    return this.withLease(actor, lease, async (query, workflowId) => {
      const job = (await query<{ tenant_id: string; step: string }>(
        'SELECT tenant_id,step FROM foundation.tenant_purge_workflow WHERE workflow_id=$1', [workflowId])).rows[0];
      if (!job || job.step !== 'DATA_CLEANUP') throw new TenantError('CONFLICT');
      const tenant = (await query<{ isolation_mode: string }>(
        'SELECT isolation_mode FROM foundation.tenant WHERE id=$1', [job.tenant_id])).rows[0];
      if (!tenant) throw new TenantError('NOT_FOUND');
      if (tenant.isolation_mode === 'SHARED') return { mode: 'SHARED_TENANT_SCOPE' };
      if (tenant.isolation_mode !== 'DEDICATED') throw new TenantError('CONFLICT');

      // 当前plan必须有唯一、已完成且由原workflow创建的VERIFY凭据；ADOPT或迁移后无法证明的目标均停止。
      const resources = await query<{ workflow_id: string; plan_version: number | string; provider_id: string;
        target_ref: string; target_kind: string; resource_ref: string | null; ownership: string | null; receipt_ref: string | null }>(
        `SELECT r.workflow_id,r.plan_version,r.provider_id,r.target_ref,r.target_kind,r.resource_ref,r.ownership,r.receipt_ref
         FROM foundation.provisioning_resource r
         JOIN foundation.workflow w ON w.id=r.workflow_id AND w.tenant_id=r.tenant_id AND w.plan_version=r.plan_version
         JOIN foundation.provisioning_plan_current pc ON pc.tenant_id=r.tenant_id AND pc.version=r.plan_version
         WHERE r.tenant_id=$1 AND w.type='PROVISION' AND w.state='COMPLETE' AND r.step='VERIFY'
           AND r.status='VERIFIED' AND r.outcome='CONFIRMED'
         ORDER BY r.plan_version DESC,r.sequence DESC LIMIT 2`, [job.tenant_id]);
      const resource = resources.rows[0];
      const planVersion = resource ? Number(resource.plan_version) : NaN;
      if (resources.rows.length !== 1 || !resource || !Number.isSafeInteger(planVersion) || planVersion < 1
        || resource.target_kind !== 'CREATE_NEW' || resource.ownership !== 'CREATED_BY_JOB'
        || !resource.resource_ref || !resource.receipt_ref) throw new TenantError('CONFLICT');

      const expectedSourceId = provisioningSourceId(resource.workflow_id, planVersion);
      const activeRoutes = await query<{ binding_version: number | string; route_binding_version: number | string | null;
        source_id: string | null; source_state: string | null }>(
        `SELECT b.version AS binding_version,r.binding_version AS route_binding_version,r.source_id,s.state AS source_state
         FROM foundation.datasource_binding b
         LEFT JOIN foundation.data_route r ON r.binding_id=b.id
         LEFT JOIN foundation.registry_node s ON s.category='DATASOURCE' AND s.id=r.source_id
         WHERE b.tenant_id=$1 AND b.state='ACTIVE' ORDER BY b.id`, [job.tenant_id]);
      if (activeRoutes.rows.length === 0 || activeRoutes.rows.some(route =>
        Number(route.binding_version) !== Number(route.route_binding_version) || route.source_id !== expectedSourceId
        || route.source_state !== 'ACTIVE')) throw new TenantError('CONFLICT');
      const shared = await query<{ shared: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id
        WHERE b.tenant_id<>$1 AND b.state='ACTIVE' AND r.source_id=$2
      ) AS shared`,[job.tenant_id,expectedSourceId]);
      if (shared.rows[0]?.shared !== false) throw new TenantError('CONFLICT');

      return {
        mode: 'OWNED_DEDICATED_RESOURCE', provisioningWorkflowId: resource.workflow_id, planVersion,
        providerId: resource.provider_id, targetRef: resource.target_ref, resourceRef: resource.resource_ref,
        receiptRef: resource.receipt_ref, ownership: 'CREATED_BY_JOB',
      };
    });
  }

  async getSecretCleanupTarget(actor: TenantContext, lease: TenantPurgeLease): Promise<TenantPurgeSecretTarget> {
    return this.withLease(actor, lease, async (query, workflowId) => {
      const job = (await query<{ tenant_id: string; step: string }>(
        'SELECT tenant_id,step FROM foundation.tenant_purge_workflow WHERE workflow_id=$1', [workflowId])).rows[0];
      if (!job || job.step !== 'SECRET_CLEANUP') throw new TenantError('CONFLICT');
      const rows = await query<{ owner_kind: string; owner_id: string; owner_slot: string; secret_ref: string; source_provider_id: string | null }>(`
        SELECT owner_kind,owner_id,owner_slot,secret_ref,source_provider_id
        FROM foundation.tenant_purge_secret_snapshot WHERE workflow_id=$1 AND tenant_id=$2
        ORDER BY owner_kind,owner_id,owner_slot LIMIT 10001`, [workflowId,job.tenant_id]);
      if (rows.rows.length > 10_000) throw new TenantError('CONFLICT');
      const references = rows.rows.map(row => {
        if (!isId(row.owner_id) || !isId(row.owner_slot) || typeof row.secret_ref !== 'string' ||
          row.secret_ref.length < 1 || row.secret_ref.length > 2048 || row.secret_ref.trim() !== row.secret_ref) throw new TenantError('CONFLICT');
        if (row.owner_kind === 'PROVISIONING_RUNTIME' || row.owner_kind === 'PROVISIONING_DATASOURCE_SOURCE') {
          if (!isId(row.source_provider_id ?? '')) throw new TenantError('CONFLICT');
          return Object.freeze({ ownerKind: row.owner_kind, ownerId: row.owner_id,
            ownerSlot: row.owner_slot, sourceProviderId: row.source_provider_id!, secretRef: row.secret_ref as OpaqueSecretRef });
        }
        if (row.owner_kind !== 'CONFIG_NODE' && row.owner_kind !== 'THIRD_PARTY_MAPPING') throw new TenantError('CONFLICT');
        return Object.freeze({ ownerKind: row.owner_kind, ownerId: row.owner_id, ownerSlot: row.owner_slot, secretRef: row.secret_ref as OpaqueSecretRef });
      });
      return Object.freeze({ tenantId: job.tenant_id, references: Object.freeze(references) });
    });
  }

  async getReceipt(actor: TenantContext, lease: TenantPurgeLease, stepKey: string): Promise<TenantPurgeStepReceipt | null> {
    return this.withLease(actor, lease, async (query, workflowId) => {
      if (!isId(stepKey)) throw new TenantError('INVALID_INPUT');
      const row = (await query<ReceiptRow>(`SELECT workflow_id,step_key,operation_key,provider_id,status,receipt_reference,version
        FROM foundation.tenant_purge_step_receipt WHERE workflow_id=$1 AND step_key=$2`, [workflowId,stepKey])).rows[0];
      return row ? hydrateReceipt(row) : null;
    });
  }

  async createReceipt(actor: TenantContext, lease: TenantPurgeLease, receipt: TenantPurgeStepReceipt): Promise<void> {
    await this.withLease(actor, lease, async (query, workflowId) => {
      if (receipt.workflowId !== workflowId || !isId(receipt.stepKey) || !isId(receipt.operationKey) || !isId(receipt.providerId)
        || receipt.status !== 'PENDING' || receipt.receiptReference !== null || receipt.version !== 1) throw new TenantError('INVALID_INPUT');
      await lockJob(query,workflowId);
      const workflow = await new PgTenantLifecycleRepository(query).getWorkflow(workflowId);
      if (!workflow || currentEffectStepKey(workflow) !== receipt.stepKey
        || receipt.operationKey !== `tenant-purge:${workflowId}:${receipt.stepKey}`) throw new TenantError('CONFLICT');
      try {
        const inserted = await query(`INSERT INTO foundation.tenant_purge_step_receipt(workflow_id,step_key,operation_key,provider_id,status,version)
          VALUES($1,$2,$3,$4,'PENDING',1)`, [workflowId,receipt.stepKey,receipt.operationKey,receipt.providerId]);
        if (inserted.rowCount !== 1) throw new TenantError('CONFLICT');
      } catch (error) { if (pgCode(error) === '23505') throw new TenantError('CONFLICT'); throw error; }
    });
  }

  async beginEffect(actor: TenantContext, lease: TenantPurgeLease, stepKey: string, expectedWorkflowVersion: number,
    expectedReceiptVersion: number): Promise<TenantPurgeStepReceipt> {
    return this.withLease(actor, lease, async (query, workflowId) => {
      if (!isId(stepKey) || !Number.isSafeInteger(expectedWorkflowVersion) || !Number.isSafeInteger(expectedReceiptVersion)) {
        throw new TenantError('INVALID_INPUT');
      }
      await lockJob(query, workflowId);
      const workflow = await new PgTenantLifecycleRepository(query).getWorkflow(workflowId);
      if (!workflow || workflow.version !== expectedWorkflowVersion || currentEffectStepKey(workflow) !== stepKey) {
        throw new TenantError('VERSION_CONFLICT');
      }
      const changed = await query<ReceiptRow>(`UPDATE foundation.tenant_purge_step_receipt SET status='DISPATCHING',
        version=version+1,updated_at=clock_timestamp() WHERE workflow_id=$1 AND step_key=$2 AND status='PENDING' AND version=$3
        RETURNING workflow_id,step_key,operation_key,provider_id,status,receipt_reference,version`,
      [workflowId,stepKey,expectedReceiptVersion]);
      if (changed.rowCount !== 1 || !changed.rows[0]) throw new TenantError('VERSION_CONFLICT');
      return hydrateReceipt(changed.rows[0]);
    });
  }

  async confirmAndAdvance(actor: TenantContext, lease: TenantPurgeLease, stepKey: string, expectedWorkflowVersion: number,
    expectedReceiptVersion: number, receiptReference: string, nextStep: TenantPurgeWorkflow['step'], nextCursor: number): Promise<void> {
    await this.withLease(actor, lease, async (query, workflowId) => {
      if (!isReceipt(receiptReference) || !Number.isSafeInteger(expectedWorkflowVersion) || !Number.isSafeInteger(expectedReceiptVersion)) throw new TenantError('INVALID_INPUT');
      const job = await lockJob(query,workflowId);
      const workflow = await new PgTenantLifecycleRepository(query).getWorkflow(workflowId);
      if (!workflow || currentEffectStepKey(workflow) !== stepKey) throw new TenantError('CONFLICT');
      assertEffectAdvance(workflow,nextStep,nextCursor);
      const updatedReceipt = await query(`UPDATE foundation.tenant_purge_step_receipt SET status='CONFIRMED',receipt_reference=$3,
        version=version+1,updated_at=clock_timestamp() WHERE workflow_id=$1 AND step_key=$2 AND status IN ('DISPATCHING','UNKNOWN') AND version=$4`,
      [workflowId,stepKey,receiptReference,expectedReceiptVersion]);
      if (updatedReceipt.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      await updateStep(query,job,expectedWorkflowVersion,nextStep,nextCursor);
      await appendPurgeEvent(query,workflowId,job.tenant_id,actor.subjectId,job.expected_tenant_version+1,'tenant.purge.step_completed',
        { tenantId:job.tenant_id, workflowId, step:workflow.step, nextStep });
    });
  }

  async advanceStep(actor: TenantContext, lease: TenantPurgeLease, expectedWorkflowVersion: number,
    expectedStep: TenantPurgeWorkflow['step'], nextStep: TenantPurgeWorkflow['step'], nextCursor: number): Promise<void> {
    await this.withLease(actor, lease, async (query, workflowId) => {
      const job = await lockJob(query,workflowId);
      if (job.step !== expectedStep) throw new TenantError('VERSION_CONFLICT');
      const workflow = await new PgTenantLifecycleRepository(query).getWorkflow(workflowId);
      if (!workflow || workflow.version !== expectedWorkflowVersion) throw new TenantError('VERSION_CONFLICT');
      if (expectedStep === 'TOMBSTONE' && nextStep === 'COMPLETE') await finalizeTombstone(query,job,expectedWorkflowVersion,actor.subjectId);
      else {
        if (expectedStep !== 'MODULE_HOOKS' || workflow.cursor < workflow.moduleHooks.length || nextStep !== 'DATA_CLEANUP' || nextCursor !== 0) throw new TenantError('CONFLICT');
        await updateStep(query,job,expectedWorkflowVersion,nextStep,nextCursor);
      }
    });
  }

  async markEffect(actor: TenantContext, lease: TenantPurgeLease, expectedWorkflowVersion: number,
    expectedReceiptVersion: number, status: 'FAILED_NO_EFFECT' | 'UNKNOWN'): Promise<void> {
    await this.withLease(actor, lease, async (query, workflowId) => {
      const job = await lockJob(query,workflowId);
      const workflow = await new PgTenantLifecycleRepository(query).getWorkflow(workflowId);
      if (!workflow || workflow.version !== expectedWorkflowVersion) throw new TenantError('VERSION_CONFLICT');
      const currentStepKey = currentEffectStepKey(workflow);
      const changed = await query(`UPDATE foundation.tenant_purge_step_receipt SET status=$3,version=version+1,updated_at=clock_timestamp()
        WHERE workflow_id=$1 AND step_key=$2 AND status IN ('DISPATCHING','UNKNOWN') AND version=$4`, [workflowId,currentStepKey,status,expectedReceiptVersion]);
      if (changed.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      const state = status === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED';
      const saved = await query(`UPDATE foundation.tenant_purge_workflow SET state=$2,resume_step=step,owner=NULL,lease_until=NULL,
        version=version+1,updated_at=clock_timestamp() WHERE workflow_id=$1 AND state='RUNNING' AND version=$3`, [workflowId,state,expectedWorkflowVersion]);
      if (saved.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      await query(`UPDATE foundation.workflow SET state=$2,owner=NULL,lease_until=NULL WHERE id=$1 AND type='TENANT_PURGE'`, [workflowId,state]);
      await appendPurgeEvent(query,workflowId,job.tenant_id,actor.subjectId,job.expected_tenant_version+1,
        status === 'UNKNOWN' ? 'tenant.purge.unknown' : 'tenant.purge.failed',
        { tenantId:job.tenant_id, workflowId, step:workflow.step, status:state });
    });
  }

  private async withLease<T>(actor: TenantContext, lease: TenantPurgeLease,
    work: (query: TransactionQuery, workflowId: string) => Promise<T>): Promise<T> {
    assertTrustedContext(actor);
    validateLease(lease);
    let authorizationFailure: TenantError | null = null;
    const result = await this.barrier.withExclusiveTransaction(async query => {
      const candidate = await query<{ tenant_id: string }>('SELECT tenant_id FROM foundation.tenant_purge_workflow WHERE workflow_id=$1', [lease.id]);
      const tenantId = candidate.rows[0]?.tenant_id;
      if (!tenantId) throw new TenantError('NOT_FOUND');
      await new PgTenantRepository(query).lockTree();
      await this.lockTenant(query,tenantId);
      try { await new PgManagementPolicy(query,this.identityRevalidator).checkManagement(actor,tenantId,'tenant:purge'); }
      catch (error) {
        if (!(error instanceof TenantError) || !['FORBIDDEN','UNAUTHENTICATED'].includes(error.code)) throw error;
        const blocked = await query<{ version: number }>(`UPDATE foundation.tenant_purge_workflow SET state='BLOCKED_AUTH',resume_step=step,
          owner=NULL,lease_until=NULL,version=version+1,updated_at=clock_timestamp()
          WHERE workflow_id=$1 AND authorized_subject_id=$2 AND state='RUNNING' AND owner=$3 AND attempt=$4 RETURNING version`,
        [lease.id,actor.subjectId,lease.owner,lease.attempt]);
        if (blocked.rowCount === 1) {
          const base = await query(`UPDATE foundation.workflow SET state='BLOCKED_AUTH',owner=NULL,lease_until=NULL
            WHERE id=$1 AND type='TENANT_PURGE' AND owner=$2 AND attempt=$3`,[lease.id,lease.owner,lease.attempt]);
          if (base.rowCount !== 1) throw new TenantError('CONFLICT');
          await appendPurgeEvent(query,lease.id,tenantId,actor.subjectId,blocked.rows[0]!.version,'tenant.purge.blocked_auth',
            { workflowId:lease.id,tenantId,authorizedSubjectId:actor.subjectId });
        }
        authorizationFailure = error;
        return undefined as T;
      }
      const job = (await query<{ authorized_subject_id: string; state: string; owner: string | null; attempt: number; lease_valid: boolean | null }>(
        `SELECT authorized_subject_id,state,owner,attempt,lease_until>clock_timestamp() AS lease_valid
         FROM foundation.tenant_purge_workflow WHERE workflow_id=$1 FOR UPDATE`, [lease.id])).rows[0];
      if (!job) throw new TenantError('NOT_FOUND');
      if (job.authorized_subject_id !== actor.subjectId) throw new TenantError('FORBIDDEN');
      if (job.state !== 'RUNNING') throw new TenantError('CONFLICT');
      if (job.owner !== lease.owner || job.attempt !== lease.attempt || job.lease_valid !== true) throw new TenantError('LEASE_LOST');
      const result = await work(query,lease.id);
      return result;
    });
    if (authorizationFailure) throw authorizationFailure;
    return result;
  }

  private async lockTenant(query: TransactionQuery, tenantId: string): Promise<void> {
    const rows = await query<{ id: string; local_state: string; provisioning_state: string }>(`SELECT t.id,t.local_state,t.provisioning_state
      FROM foundation.tenant t JOIN foundation.tenant_closure c ON c.ancestor_id=t.id
      WHERE c.descendant_id=$1 ORDER BY t.id FOR UPDATE OF t`, [tenantId]);
    const target = rows.rows.find(row => row.id === tenantId);
    if (!target) throw new TenantError('NOT_FOUND');
    if (target.local_state !== 'PURGING' || target.provisioning_state !== 'READY') throw new TenantError('CONFLICT');
  }
}

type JobRow = { workflow_id: string; tenant_id: string; expected_tenant_version: number; state: string; step: string; cursor: number;
  version: number | string; request_id: string | null };
async function lockJob(query: TransactionQuery, id: string): Promise<JobRow> {
  const row = (await query<JobRow>(`SELECT p.workflow_id,p.tenant_id,p.expected_tenant_version,p.state,p.step,p.cursor,p.version,
      COALESCE(w.request_id,(SELECT a.request_id FROM foundation.audit a
        JOIN foundation.outbox o ON o.event_id=a.event_id AND o.payload->>'workflowId'=p.workflow_id
        WHERE a.aggregate_id='tenant:'||p.tenant_id AND a.action='tenant.purge.requested'
        ORDER BY a.occurred_at,a.event_id LIMIT 1)) AS request_id
    FROM foundation.tenant_purge_workflow p JOIN foundation.workflow w ON w.id=p.workflow_id AND w.type='TENANT_PURGE'
    WHERE p.workflow_id=$1 FOR UPDATE OF p,w`,[id])).rows[0];
  if (!row || row.state !== 'RUNNING') throw new TenantError('CONFLICT');
  return row;
}
function currentEffectStepKey(workflow: TenantPurgeWorkflow | null): string {
  if (!workflow) throw new TenantError('NOT_FOUND');
  if (workflow.step === 'MODULE_HOOKS') {
    const hook = workflow.moduleHooks[workflow.cursor];
    if (!hook) throw new TenantError('CONFLICT');
    return `hook:${hook.id}`;
  }
  if (workflow.step === 'DATA_CLEANUP') return 'data:tenant-scope';
  if (workflow.step === 'SECRET_CLEANUP') return 'secret:tenant-references';
  throw new TenantError('CONFLICT');
}
function assertEffectAdvance(workflow: TenantPurgeWorkflow, nextStep: TenantPurgeWorkflow['step'], nextCursor: number): void {
  if (workflow.step === 'MODULE_HOOKS') {
    const cursor = workflow.cursor + 1;
    if (cursor < workflow.moduleHooks.length && nextStep === 'MODULE_HOOKS' && nextCursor === cursor) return;
    if (cursor === workflow.moduleHooks.length && nextStep === 'DATA_CLEANUP' && nextCursor === 0) return;
  } else if (workflow.step === 'DATA_CLEANUP' && nextStep === 'SECRET_CLEANUP' && nextCursor === 0) return;
  else if (workflow.step === 'SECRET_CLEANUP' && nextStep === 'TOMBSTONE' && nextCursor === 0) return;
  throw new TenantError('CONFLICT');
}
async function updateStep(query: TransactionQuery, job: JobRow, expectedVersion: number,
  nextStep: TenantPurgeWorkflow['step'], nextCursor: number): Promise<void> {
  const currentVersion = Number(job.version);
  if (currentVersion !== expectedVersion || !Number.isSafeInteger(nextCursor) || nextCursor < 0 || nextCursor > 10_000) throw new TenantError('VERSION_CONFLICT');
  const saved = await query(`UPDATE foundation.tenant_purge_workflow SET step=$2,cursor=$3,version=version+1,updated_at=clock_timestamp()
    WHERE workflow_id=$1 AND state='RUNNING' AND version=$4`, [job.workflow_id,nextStep,nextCursor,expectedVersion]);
  if (saved.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  const base = await query(`UPDATE foundation.workflow SET step=$2 WHERE id=$1 AND state='RUNNING' AND type='TENANT_PURGE'`, [job.workflow_id,nextStep]);
  if (base.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
}
async function finalizeTombstone(query: TransactionQuery, job: JobRow, expectedVersion: number, actorId: string): Promise<void> {
  if (job.step !== 'TOMBSTONE' || Number(job.version) !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
  if (!job.request_id || !job.request_id.trim() || job.request_id.trim() !== job.request_id) throw new TenantError('CONFLICT');
  const receipts = await query<{ bad: boolean }>(`SELECT EXISTS(SELECT 1 FROM foundation.tenant_purge_step_receipt
    WHERE workflow_id=$1 AND status<>'CONFIRMED') AS bad`, [job.workflow_id]);
  const freeze = await query<{ mode: string; purge_workflow_id: string | null }>(
    'SELECT mode,purge_workflow_id FROM foundation.security_freeze WHERE tenant_id=$1 FOR UPDATE',[job.tenant_id]);
  if (receipts.rows[0]?.bad || freeze.rows[0]?.mode !== 'ALL_FROZEN' || freeze.rows[0]?.purge_workflow_id !== job.workflow_id) throw new TenantError('CONFLICT');
  // 固定、显式的控制面清理清单；审计、workflow与provisioning凭据继续作为墓碑证据保留。
  await query("SELECT set_config('foundation.tenant_purge_cleanup',$1,true)",[job.workflow_id]);
  await query("UPDATE foundation.membership SET state='REVOKED',version=version+1 WHERE tenant_id=$1 AND state='ACTIVE'",[job.tenant_id]);
  await query("UPDATE foundation.access_grant SET state='REVOKED',version=version+1 WHERE target_tenant_id=$1 AND state='ACTIVE'",[job.tenant_id]);
  await query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE scope_type='SUBTREE' AND scope_tenant_id=$1 AND state='ACTIVE'",[job.tenant_id]);
  // 该租户树排他锁已在 withLease 中取得；允许级联配置写绕过跨租户的全scope锁。
  await query("SELECT set_config('foundation.config_service_write','on',true)");
  await query(`DELETE FROM foundation.secret_binding b WHERE b.owner_kind='CONFIG_NODE' AND EXISTS(
    SELECT 1 FROM foundation.config_node n JOIN foundation.config_scope s ON s.id=n.scope_id
    WHERE n.id=b.owner_id AND s.tenant_id=$1)`,[job.tenant_id]);
  await query(`DELETE FROM foundation.secret_binding b WHERE b.owner_kind='THIRD_PARTY_MAPPING' AND EXISTS(
    SELECT 1 FROM foundation.third_party_tenant_mapping m WHERE m.id=b.owner_id AND m.tenant_id=$1)`,[job.tenant_id]);
  await query(`DELETE FROM foundation.secret_binding b WHERE b.owner_kind='DATASOURCE_SOURCE' AND EXISTS(
    SELECT 1 FROM foundation.tenant_purge_secret_snapshot s WHERE s.workflow_id=$1
      AND s.owner_kind='PROVISIONING_DATASOURCE_SOURCE' AND s.owner_id=b.owner_id AND s.owner_slot=b.owner_slot)`,[job.workflow_id]);
  await query(`DELETE FROM foundation.data_route r USING foundation.datasource_binding b
    WHERE r.binding_id=b.id AND b.tenant_id=$1`,[job.tenant_id]);
  await query('DELETE FROM foundation.datasource_binding WHERE tenant_id=$1',[job.tenant_id]);
  await query('DELETE FROM foundation.third_party_tenant_mapping WHERE tenant_id=$1',[job.tenant_id]);
  await query("DELETE FROM foundation.config_scope WHERE tenant_id=$1 AND scope_type='TENANT'",[job.tenant_id]);
  await query('DELETE FROM foundation.tenant_purge_secret_snapshot WHERE workflow_id=$1',[job.workflow_id]);
  const tenant = await query<{ version: number }>(`UPDATE foundation.tenant SET local_state='PURGED',name='[PURGED]',description='',order_key='[PURGED]',parent_id=NULL,version=version+1
    WHERE id=$1 AND local_state='PURGING' AND version=$2 RETURNING version`, [job.tenant_id,job.expected_tenant_version+1]);
  const finalVersion = tenant.rows[0]?.version;
  if (typeof finalVersion !== 'number' || !Number.isSafeInteger(finalVersion)) throw new TenantError('VERSION_CONFLICT');
  await query('DELETE FROM foundation.tenant_closure WHERE ancestor_id=$1 OR descendant_id=$1',[job.tenant_id]);
  await new PgTenantRepository(query).incrementTreeVersion();
  await query('DELETE FROM foundation.tenant_lifecycle WHERE tenant_id=$1',[job.tenant_id]);
  await query('INSERT INTO foundation.tenant_purge_tombstone(tenant_id,workflow_id,tombstoned_at,final_tenant_version) VALUES($1,$2,clock_timestamp(),$3)',[job.tenant_id,job.workflow_id,finalVersion]);
  const saved = await query(`UPDATE foundation.tenant_purge_workflow SET state='COMPLETE',step='COMPLETE',resume_step=NULL,owner=NULL,lease_until=NULL,
    cursor=0,version=version+1,updated_at=clock_timestamp() WHERE workflow_id=$1 AND state='RUNNING' AND version=$2`,[job.workflow_id,expectedVersion]);
  if (saved.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  const base = await query(`UPDATE foundation.workflow SET state='COMPLETE',step='COMPLETE',owner=NULL,lease_until=NULL WHERE id=$1 AND type='TENANT_PURGE' AND state='RUNNING'`,[job.workflow_id]);
  if (base.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  const eventId = `purge:${job.workflow_id}`;
  await query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
    VALUES($1,$2,$3,$4,'tenant.purged',$5,clock_timestamp())`,[eventId,`tenant:${job.tenant_id}`,finalVersion,actorId,job.request_id]);
  await insertValidatedOutbox(query,{ eventId,aggregateId:`tenant:${job.tenant_id}`,aggregateVersion:finalVersion,type:'tenant.purged',
    payload:{tenantId:job.tenant_id,workflowId:job.workflow_id,version:finalVersion},occurredAt:new Date().toISOString() });
}
function hydrateReceipt(row: ReceiptRow): TenantPurgeStepReceipt {
  const version=Number(row.version);
  if(!Number.isSafeInteger(version)||version<1)throw new TenantError('CONFLICT');
  return {workflowId:row.workflow_id,stepKey:row.step_key,operationKey:row.operation_key,providerId:row.provider_id,status:row.status,receiptReference:row.receipt_reference,version};
}
function validateLease(lease: TenantPurgeLease): void {
  if(!lease||!isId(lease.id)||!isId(lease.owner)||!Number.isSafeInteger(lease.attempt)||lease.attempt<1)throw new TenantError('INVALID_LEASE');
}
function isId(value: unknown): value is string { return typeof value==='string'&&value.length>0&&value.length<=240&&value.trim()===value; }
function isReceipt(value: unknown): value is string { return typeof value==='string'&&value.length>0&&value.length<=512&&value.trim()===value; }
function pgCode(error: unknown): string | null { return typeof error==='object'&&error!==null&&'code' in error&&typeof error.code==='string'?error.code:null; }
function provisioningSourceId(workflowId: string, planVersion: number): string {
  return `source-${createHash('sha256').update(`${workflowId}\0${planVersion}`).digest('hex').slice(0,32)}`;
}
async function appendPurgeEvent(query: TransactionQuery, workflowId: string, tenantId: string, actorId: string, _tenantVersion: number,
  type: string, payload: Record<string, string | number>): Promise<void> {
  const current = (await query<{ version: number }>(`SELECT COALESCE(MAX(aggregate_version),0)::int AS version
    FROM foundation.audit WHERE aggregate_id=$1`,[workflowId])).rows[0]?.version;
  const version = Number(current) + 1;
  if (!Number.isSafeInteger(version) || version < 1 || version > 2_147_483_647) throw new TenantError('VERSION_CONFLICT');
  const eventId=randomUUID(); const aggregateId=workflowId;
  const requestId = await readPurgeRequestId(query,workflowId);
  await query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())`,[eventId,aggregateId,version,actorId,type,requestId]);
  await insertValidatedOutbox(query,{ eventId,aggregateId,aggregateVersion:version,type,payload,occurredAt:new Date().toISOString() });
}
async function readPurgeRequestId(query: TransactionQuery, workflowId: string): Promise<string> {
  const row = (await query<{ request_id: string | null }>(`SELECT COALESCE(w.request_id,(SELECT a.request_id FROM foundation.audit a
    JOIN foundation.outbox o ON o.event_id=a.event_id AND o.payload->>'workflowId'=p.workflow_id
    WHERE a.aggregate_id='tenant:'||p.tenant_id AND a.action='tenant.purge.requested'
    ORDER BY a.occurred_at,a.event_id LIMIT 1)) AS request_id
    FROM foundation.tenant_purge_workflow p JOIN foundation.workflow w ON w.id=p.workflow_id AND w.type='TENANT_PURGE'
    WHERE p.workflow_id=$1`,[workflowId])).rows[0];
  if (!row?.request_id || row.request_id.trim() !== row.request_id) throw new TenantError('CONFLICT');
  return row.request_id;
}
