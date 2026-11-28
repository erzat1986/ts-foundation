import { randomUUID } from 'node:crypto';
import { TenantError } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator, ProvisioningExecutionLease, ProvisioningPlan, ProvisioningResource, ProvisioningWorkflowClaim, ProvisioningWorkflowProgress, ProvisioningWorkflowRepository, ProvisioningWorkflowSnapshot, ProvisioningWorkflowStep, TenantContext } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { Pool, QueryResultRow } from 'pg';
import { PgManagementPolicy } from './management-policy.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { PgTenantRepository, type TransactionQuery } from './tenant-repository.js';
import { PgProvisioningResourceRepository } from './provisioning-resource-repository.js';
import { insertValidatedOutbox } from './outbox-event-writer.js';

interface ClaimRow extends QueryResultRow {
  tenant_id: string;
  type: string;
  state: string;
  step: string;
  attempt: number;
  owner: string | null;
  lease_until: Date | string | null;
  lease_valid: boolean | null;
  plan_version: string | number | null;
  initiator_subject_id: string | null;
  authorized_subject_id: string | null;
  handoff_version: string | number;
}

const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;
const isAuthorizationDenial = (error: unknown): error is TenantError => error instanceof TenantError
  && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED');

/** Fixed provisioning claim boundary; callers cannot claim another subject's workflow. */
export class PgProvisioningWorkflowClaimRepository implements ProvisioningWorkflowRepository {
  private readonly pool: Pool;
  private readonly barrier: PgSecurityBarrier;
  private readonly identityRevalidator: IdentityRevalidator | undefined;

  constructor(pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    this.pool = pool;
    this.barrier = new PgSecurityBarrier(pool, options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs });
    this.identityRevalidator = options.identityRevalidator;
  }

  async claim(actor: TenantContext, workflowId: string, workerId: string, leaseMs: number): Promise<ProvisioningWorkflowClaim> {
    assertTrustedContext(actor);
    if (!validId(workflowId) || !validId(workerId) || workerId.trim() !== workerId
      || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) throw new TenantError('INVALID_LEASE');

    return this.barrier.withExclusiveTransaction(async query => {
      const candidate = await query<{ tenant_id: string }>('SELECT tenant_id FROM foundation.workflow WHERE id=$1', [workflowId]);
      const tenantId = candidate.rows[0]?.tenant_id;
      if (!tenantId) throw new TenantError('NOT_FOUND');

      // 与控制面其他写路径保持一致：先租户树和祖先行，再workflow行。
      const tenants = new PgTenantRepository(query);
      await tenants.lockTree();
      const lockedTenants = await query<{ id: string; local_state: string; provisioning_state: string }>(`SELECT t.id,t.local_state,t.provisioning_state FROM foundation.tenant t
        JOIN foundation.tenant_closure c ON c.ancestor_id=t.id
        WHERE c.descendant_id=$1 ORDER BY t.id FOR UPDATE OF t`, [tenantId]);
      const targetTenant = lockedTenants.rows.find(row => row.id === tenantId);
      if (!targetTenant) throw new TenantError('NOT_FOUND');

      const row = (await query<ClaimRow>(`SELECT w.tenant_id,w.type,w.state,w.step,w.attempt,w.owner,w.lease_until,
        w.lease_until>clock_timestamp() AS lease_valid,w.plan_version,w.initiator_subject_id,
        w.authorized_subject_id,w.handoff_version
        FROM foundation.workflow w WHERE w.id=$1 FOR UPDATE`, [workflowId])).rows[0];
      if (!row || row.tenant_id !== tenantId || row.type !== 'PROVISION') throw new TenantError('NOT_FOUND');
      if (row.authorized_subject_id === null || row.initiator_subject_id === null || row.authorized_subject_id !== actor.subjectId) {
        throw new TenantError('FORBIDDEN');
      }

      try {
        await new PgManagementPolicy(query, this.identityRevalidator).checkManagement(actor, tenantId, 'tenant:provision');
      } catch (error) {
        if (!isAuthorizationDenial(error)) throw error;
        if (row.state === 'PENDING' || row.state === 'RUNNING') {
          await this.blockRevokedSubject(query, row, workflowId, actor.subjectId);
          return { status: 'BLOCKED_AUTH' };
        }
        throw new TenantError('FORBIDDEN');
      }
      if (row.state === 'COMPLETE') return { status: 'COMPLETE' };
      if (row.state === 'BLOCKED_AUTH') return { status: 'BLOCKED_AUTH' };
      if (row.state !== 'PENDING' && row.state !== 'RUNNING') throw new TenantError('CONFLICT');
      if (!['ACTIVE', 'INACTIVE'].includes(targetTenant.local_state) || targetTenant.provisioning_state !== 'PROVISIONING') {
        throw new TenantError('CONFLICT');
      }
      if (lockedTenants.rows.some(ancestor => ancestor.id !== tenantId
        && (ancestor.local_state !== 'ACTIVE' || ancestor.provisioning_state !== 'READY'))) throw new TenantError('CONFLICT');

      const planVersion = Number(row.plan_version);
      if (!Number.isSafeInteger(planVersion) || planVersion < 1) throw new TenantError('CONFLICT');
      const plan = await query<{ target_kind: 'CREATE_NEW' | 'ADOPT_EXISTING' }>(
        'SELECT target_kind FROM foundation.provisioning_plan WHERE tenant_id=$1 AND version=$2', [tenantId,planVersion]);
      const targetKind = plan.rows[0]?.target_kind;
      if (!targetKind) throw new TenantError('CONFLICT');

      const activeLease = row.state === 'RUNNING' && row.lease_valid === true;
      if (activeLease && row.owner !== workerId) return { status: 'BUSY' };
      if (!Number.isSafeInteger(row.attempt) || row.attempt < 0 || row.attempt >= 2_147_483_647) throw new TenantError('CONFLICT');
      const claimedLease = activeLease
        ? (await query<{ id: string; owner: string; attempt: number }>(`UPDATE foundation.workflow
          SET lease_until=clock_timestamp()+$3*interval '1 millisecond'
          WHERE id=$1 AND owner=$2 AND attempt=$4 AND state='RUNNING' AND lease_until>clock_timestamp()
          RETURNING id,owner,attempt`, [workflowId,workerId,leaseMs,row.attempt])).rows[0]
        : (await query<{ id: string; owner: string; attempt: number }>(`UPDATE foundation.workflow
          SET owner=$2,attempt=attempt+1,lease_until=clock_timestamp()+$3*interval '1 millisecond',state='RUNNING'
          WHERE id=$1 AND authorized_subject_id=$4 AND state IN ('PENDING','RUNNING')
            AND (lease_until IS NULL OR lease_until<=clock_timestamp())
          RETURNING id,owner,attempt`, [workflowId,workerId,leaseMs,actor.subjectId])).rows[0];
      if (!claimedLease) return { status: 'BUSY' };

      const step = this.resolveStep(row.step,targetKind);
      const workflow: ProvisioningWorkflowSnapshot = {
        id: workflowId,
        tenantId,
        planVersion,
        initiatorSubjectId: row.initiator_subject_id,
        authorizedSubjectId: row.authorized_subject_id,
        state: 'RUNNING',
        step,
      };
      return { status: 'CLAIMED', workflow, lease: claimedLease };
    });
  }

  async readForExecution(actor: TenantContext, lease: ProvisioningExecutionLease): Promise<ProvisioningWorkflowProgress> {
    return this.barrier.withExclusiveTransaction(async query => {
      const { workflow, plan } = await this.loadCurrentExecution(query, actor, lease);
      const latestResource = await new PgProvisioningResourceRepository(query).getLatest(workflow.id);
      return { workflow, plan, latestResource };
    });
  }

  async checkpoint(actor: TenantContext, lease: ProvisioningExecutionLease, nextStep: ProvisioningWorkflowStep): Promise<void> {
    await this.barrier.withExclusiveTransaction(async query => {
      const { workflow } = await this.loadCurrentExecution(query, actor, lease);
      const expectedNext: Partial<Record<ProvisioningWorkflowStep, ProvisioningWorkflowStep>> = {
        CREATE: 'MIGRATE', ADOPT: 'MIGRATE', MIGRATE: 'VERIFY', VERIFY: 'COMPLETE',
      };
      if (expectedNext[workflow.step] !== nextStep) throw new TenantError('CONFLICT');
      const latest = await new PgProvisioningResourceRepository(query).getLatest(workflow.id);
      const validResult = hasExpectedResourceStatus(workflow.step, latest?.status);
      if (!validResult) throw new TenantError('CONFLICT');
      const updated = await query(`UPDATE foundation.workflow SET step=$1
        WHERE id=$2 AND authorized_subject_id=$3 AND state='RUNNING' AND owner=$4 AND attempt=$5
          AND lease_until>clock_timestamp()`, [nextStep,workflow.id,actor.subjectId,lease.owner,lease.attempt]);
      if (updated.rowCount !== 1) throw new TenantError('LEASE_LOST');
    });
  }

  private async loadCurrentExecution(query: TransactionQuery, actor: TenantContext, lease: ProvisioningExecutionLease): Promise<{
    readonly workflow: ProvisioningWorkflowSnapshot; readonly plan: ProvisioningPlan;
  }> {
    assertTrustedContext(actor);
    if (!lease || !validId(lease.id) || !validId(lease.owner) || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1) {
      throw new TenantError('INVALID_LEASE');
    }
    const candidate = await query<{ tenant_id: string }>('SELECT tenant_id FROM foundation.workflow WHERE id=$1', [lease.id]);
    const tenantId = candidate.rows[0]?.tenant_id;
    if (!tenantId) throw new TenantError('NOT_FOUND');
    const tenants = new PgTenantRepository(query);
    await tenants.lockTree();
    const lockedTenants = await query<{ id: string; local_state: string; provisioning_state: string }>(`SELECT t.id,t.local_state,t.provisioning_state FROM foundation.tenant t
      JOIN foundation.tenant_closure c ON c.ancestor_id=t.id
      WHERE c.descendant_id=$1 ORDER BY t.id FOR UPDATE OF t`, [tenantId]);
    const targetTenant = lockedTenants.rows.find(row => row.id === tenantId);
    if (!targetTenant) throw new TenantError('NOT_FOUND');
    if (!['ACTIVE','INACTIVE'].includes(targetTenant.local_state) || targetTenant.provisioning_state !== 'PROVISIONING') {
      throw new TenantError('CONFLICT');
    }
    if (lockedTenants.rows.some(row => row.id !== tenantId
      && (row.local_state !== 'ACTIVE' || row.provisioning_state !== 'READY'))) throw new TenantError('CONFLICT');
    const row = (await query<ClaimRow>(`SELECT w.tenant_id,w.type,w.state,w.step,w.attempt,w.owner,w.lease_until,
      w.lease_until>clock_timestamp() AS lease_valid,w.plan_version,w.initiator_subject_id,
      w.authorized_subject_id,w.handoff_version
      FROM foundation.workflow w WHERE w.id=$1 FOR UPDATE`, [lease.id])).rows[0];
    if (!row || row.tenant_id !== tenantId || row.type !== 'PROVISION') throw new TenantError('NOT_FOUND');
    if (row.authorized_subject_id !== actor.subjectId) throw new TenantError('FORBIDDEN');
    if (row.state !== 'RUNNING' || row.owner !== lease.owner || row.attempt !== lease.attempt || row.lease_valid !== true) {
      throw new TenantError('LEASE_LOST');
    }
    await new PgManagementPolicy(query, this.identityRevalidator).checkManagement(actor, tenantId, 'tenant:provision');
    const planVersion = Number(row.plan_version);
    if (!Number.isSafeInteger(planVersion) || planVersion < 1 || !row.initiator_subject_id) throw new TenantError('CONFLICT');
    const planRow = (await query<{ tenant_id: string; version: string | number; target_kind: ProvisioningPlan['targetKind'];
      provider_id: string; target_ref: string; migration_policy_id: string; routes: ProvisioningPlan['routes']; created_at: Date | string }>(
      `SELECT tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_at
       FROM foundation.provisioning_plan WHERE tenant_id=$1 AND version=$2`, [tenantId,planVersion])).rows[0];
    if (!planRow || !Array.isArray(planRow.routes)) throw new TenantError('CONFLICT');
    const plan: ProvisioningPlan = Object.freeze({ tenantId: planRow.tenant_id, version: Number(planRow.version),
      targetKind: planRow.target_kind, providerId: planRow.provider_id, targetRef: planRow.target_ref,
      migrationPolicyId: planRow.migration_policy_id, routes: Object.freeze(planRow.routes),
      createdAt: planRow.created_at instanceof Date ? planRow.created_at.toISOString() : new Date(planRow.created_at).toISOString() });
    const workflow: ProvisioningWorkflowSnapshot = Object.freeze({ id: lease.id, tenantId, planVersion,
      initiatorSubjectId: row.initiator_subject_id, authorizedSubjectId: row.authorized_subject_id,
      state: 'RUNNING', step: this.resolveStep(row.step, plan.targetKind) });
    return { workflow, plan };
  }

  private resolveStep(step: string, targetKind: 'CREATE_NEW' | 'ADOPT_EXISTING'): ProvisioningWorkflowStep {
    if (step === 'REQUESTED') return targetKind === 'CREATE_NEW' ? 'CREATE' : 'ADOPT';
    if (['CREATE','ADOPT','MIGRATE','VERIFY','COMPLETE'].includes(step)) return step as ProvisioningWorkflowStep;
    throw new TenantError('CONFLICT');
  }

  private async blockRevokedSubject(query: TransactionQuery, workflow: ClaimRow, workflowId: string, actorSubjectId: string): Promise<void> {
    const blocked = await query(`UPDATE foundation.workflow SET state='BLOCKED_AUTH',owner=NULL,lease_until=NULL
      WHERE id=$1 AND authorized_subject_id=$2 AND state IN ('PENDING','RUNNING')`, [workflowId,actorSubjectId]);
    if (blocked.rowCount !== 1) throw new TenantError('CONFLICT');
    const version = await query<{ aggregate_version: number }>(
      'SELECT COALESCE(MAX(aggregate_version),0)::int+1 AS aggregate_version FROM foundation.audit WHERE aggregate_id=$1', [workflowId]);
    const aggregateVersion = version.rows[0]?.aggregate_version;
    if (aggregateVersion === undefined || !Number.isSafeInteger(aggregateVersion) || aggregateVersion < 1) throw new TenantError('CONFLICT');
    const eventId = randomUUID();
    await query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,$3,$4,'tenant.provision.blocked_auth',$1,clock_timestamp())`, [eventId,workflowId,aggregateVersion,actorSubjectId]);
    await insertValidatedOutbox(query,{ eventId,aggregateId:workflowId,aggregateVersion,type:'tenant.provision.blocked_auth',
      payload:{ workflowId,tenantId:workflow.tenant_id,authorizedSubjectId:actorSubjectId,handoffVersion:Number(workflow.handoff_version) },
      occurredAt:new Date().toISOString() });
  }
}

function hasExpectedResourceStatus(step: ProvisioningWorkflowStep, status: ProvisioningResource['status'] | undefined): boolean {
  switch (step) {
    case 'CREATE': return status === 'RESOURCE_CONFIRMED';
    case 'ADOPT': return status === 'ADOPTED_EXTERNAL';
    case 'MIGRATE': return status === 'MIGRATED';
    case 'VERIFY': return status === 'VERIFIED';
    default: return false;
  }
}
