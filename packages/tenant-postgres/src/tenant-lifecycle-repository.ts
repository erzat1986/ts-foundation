import { createHash } from 'node:crypto';
import { TenantError } from '@ts-foundation/tenant-core';
import type {
  CreateTenantPurgeWorkflow, PurgeConfirmation, PurgeRequestOutcome, TenantLifecycleRecord,
  TenantPurgeWorkflow,
} from '@ts-foundation/tenant-core';
import type { TenantLifecycleRepository } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';
import { PgRequestIdempotencyRepository } from './request-idempotency-repository.js';

type LifecycleRow = { tenant_id: string; archived_at: Date | string; purge_eligible_at: Date | string; archived_by: string; version: number | string };
type ConfirmationRow = { id: string; tenant_id: string; actor_subject_id: string; actor_session_ref: string;
  expected_tenant_version: number; expires_at: Date | string; consumed_workflow_id: string | null };
type WorkflowRow = { workflow_id: string; tenant_id: string; initiator_subject_id: string; initiator_session_ref: string;
  authorized_subject_id: string; confirmation_id: string; module_hooks: unknown; expected_tenant_version: number; state: TenantPurgeWorkflow['state'];
  step: TenantPurgeWorkflow['step']; resume_step: TenantPurgeWorkflow['resumeStep']; attempt: number; owner: string | null;
  security_intent_id: string | null; cursor: number; lease_until: Date | string | null; version: number | string; created_at: Date | string; updated_at: Date | string };

/** M12专属持久化适配器；所有写入均由外层UnitOfWork/安全屏障事务控制。 */
export class PgTenantLifecycleRepository extends PgRequestIdempotencyRepository implements TenantLifecycleRepository {
  constructor(query: TransactionQuery) { super(query); }

  async assertStateChangeAllowed(tenantId: string): Promise<void> {
    const id = validId(tenantId);
    const tenant = await this.query('SELECT id FROM foundation.tenant WHERE id=$1 FOR UPDATE', [id]);
    if (tenant.rowCount !== 1) return;
    const freeze = await this.query(`SELECT 1 FROM foundation.security_freeze f
      JOIN foundation.tenant_closure c ON c.ancestor_id=f.tenant_id
      WHERE c.descendant_id=$1 LIMIT 1`, [id]);
    if (freeze.rowCount !== 0) throw new TenantError('TENANT_FROZEN');
    const unresolved = await this.query(`SELECT 1 FROM foundation.security_effect
      WHERE $1=ANY(ancestor_ids) AND kind IN ('WRITE','EFFECT') AND state IN ('STARTED','UNKNOWN') LIMIT 1`, [id]);
    if (unresolved.rowCount !== 0) throw new TenantError('CONFLICT');
    // RUNNING开通工作流可能正在调用外部provider；树锁保证此检查与claim/生命周期变更串行。
    const provisioning = await this.query(`SELECT 1 FROM foundation.workflow w
      JOIN foundation.tenant_closure c ON c.descendant_id=w.tenant_id
      WHERE c.ancestor_id=$1 AND w.type='PROVISION' AND w.state='RUNNING' LIMIT 1`, [id]);
    if (provisioning.rowCount !== 0) throw new TenantError('CONFLICT');
  }

  async getRecord(tenantId: string): Promise<TenantLifecycleRecord | null> {
    const result = await this.query<LifecycleRow>('SELECT tenant_id,archived_at,purge_eligible_at,archived_by,version FROM foundation.tenant_lifecycle WHERE tenant_id=$1', [validId(tenantId)]);
    const row = result.rows[0];
    return row ? { tenantId: row.tenant_id, archivedAt: iso(row.archived_at), purgeEligibleAt: iso(row.purge_eligible_at),
      archivedBy: row.archived_by, version: Number(row.version) } : null;
  }

  async saveArchiveRecord(record: TenantLifecycleRecord, expectedVersion: number): Promise<void> {
    assertRecord(record);
    const result = await this.query(`INSERT INTO foundation.tenant_lifecycle(tenant_id,archived_at,purge_eligible_at,archived_by,version)
      SELECT $1,$2,$3,$4,$5::integer FROM foundation.tenant WHERE id=$1 AND local_state='ARCHIVED' AND version=$5::integer AND $5::integer=$6::integer`,
    [record.tenantId,record.archivedAt,record.purgeEligibleAt,record.archivedBy,record.version,expectedVersion+1]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }

  async clearArchiveRecord(tenantId: string, expectedVersion: number): Promise<void> {
    const result = await this.query('DELETE FROM foundation.tenant_lifecycle WHERE tenant_id=$1 AND version=$2', [validId(tenantId),expectedVersion]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }

  async assertRestoreReady(tenantId: string, expectedTenantVersion: number): Promise<void> {
    const tenant = await this.query<{ local_state: string; version: number }>(
      'SELECT local_state,version FROM foundation.tenant WHERE id=$1 FOR SHARE', [validId(tenantId)]);
    if (tenant.rows[0]?.local_state !== 'ARCHIVED' || tenant.rows[0].version !== expectedTenantVersion) throw new TenantError('VERSION_CONFLICT');
    const purge = await this.query<{ workflow_id: string }>(`SELECT workflow_id FROM foundation.tenant_purge_workflow
      WHERE tenant_id=$1 AND state<>'COMPLETE' LIMIT 1 FOR UPDATE`, [tenantId]);
    if (purge.rowCount !== 0) throw new TenantError('CONFLICT');
    const routes = await this.query<{ active_count: number; invalid_count: number }>(`SELECT count(*) FILTER (WHERE b.state='ACTIVE')::int AS active_count,
        count(*) FILTER (WHERE b.state='ACTIVE' AND (r.id IS NULL OR source.id IS NULL
          OR r.binding_version<>b.version OR source.state<>'ACTIVE' OR NOT source.secret_configured))::int AS invalid_count
      FROM foundation.datasource_binding b
      LEFT JOIN foundation.data_route r ON r.binding_id=b.id
      LEFT JOIN foundation.registry_node source ON source.category='DATASOURCE' AND source.id=r.source_id
      WHERE b.tenant_id=$1`, [tenantId]);
    if (!routes.rows[0] || routes.rows[0].active_count < 1 || routes.rows[0].invalid_count !== 0) throw new TenantError('ROUTE_NOT_CONFIGURED');
    const migration = await this.query(`SELECT 1 FROM foundation.isolation_migration WHERE tenant_id=$1
      AND state NOT IN ('COMPLETE','ROLLED_BACK') LIMIT 1`, [tenantId]);
    if ((migration.rowCount ?? migration.rows.length) > 0) throw new TenantError('CONFLICT');
  }

  async createConfirmation(confirmation: PurgeConfirmation): Promise<void> {
    assertConfirmation(confirmation);
    const result = await this.query(`INSERT INTO foundation.tenant_purge_confirmation
      (id,tenant_id,actor_subject_id,actor_session_ref,expected_tenant_version,expires_at)
      SELECT $1,$2,$3,$4,$5,$6 FROM foundation.tenant t JOIN foundation.tenant_lifecycle l ON l.tenant_id=t.id
      WHERE t.id=$2 AND t.local_state='ARCHIVED' AND t.version=$5 AND l.version=$5 AND l.purge_eligible_at<=clock_timestamp()`,
    [confirmation.id,confirmation.tenantId,confirmation.actorSubjectId,confirmation.actorSessionRef,confirmation.expectedTenantVersion,confirmation.expiresAt]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }

  async getConfirmation(confirmationId: string): Promise<PurgeConfirmation | null> {
    const result = await this.query<ConfirmationRow>(`SELECT id,tenant_id,actor_subject_id,actor_session_ref,expected_tenant_version,
      expires_at,consumed_workflow_id FROM foundation.tenant_purge_confirmation WHERE id=$1`, [validId(confirmationId)]);
    const row = result.rows[0];
    return row ? hydrateConfirmation(row) : null;
  }

  async consumeConfirmationAndCreateWorkflow(confirmationId: string, workflow: CreateTenantPurgeWorkflow): Promise<PurgeRequestOutcome> {
    assertWorkflow(workflow);
    const selected = await this.query<ConfirmationRow>(`SELECT id,tenant_id,actor_subject_id,actor_session_ref,expected_tenant_version,
      expires_at,consumed_workflow_id FROM foundation.tenant_purge_confirmation WHERE id=$1 FOR UPDATE`, [confirmationId]);
    const confirmation = selected.rows[0];
    if (!confirmation) throw new TenantError('NOT_FOUND');
    if (confirmation.consumed_workflow_id) {
      const existing = await this.getWorkflow(confirmation.consumed_workflow_id);
      if (!existing || existing.tenantId !== workflow.tenantId || existing.expectedTenantVersion !== workflow.expectedTenantVersion
        || existing.confirmationId !== confirmationId) throw new TenantError('CONFLICT');
      return { status: 'REPLAYED', workflowId: existing.id, tenantId: existing.tenantId,
        expectedTenantVersion: existing.expectedTenantVersion };
    }
    if (iso(confirmation.expires_at) <= workflow.createdAt || confirmation.tenant_id !== workflow.tenantId
      || confirmation.actor_subject_id !== workflow.initiatorSubjectId || confirmation.actor_session_ref !== workflow.initiatorSessionRef
      || confirmation.expected_tenant_version !== workflow.expectedTenantVersion) throw new TenantError('CONFLICT');
    const active = await this.query(`SELECT 1 FROM foundation.tenant_purge_workflow WHERE tenant_id=$1 AND state<>'COMPLETE' FOR UPDATE`, [workflow.tenantId]);
    if (active.rowCount) throw new TenantError('CONFLICT');
    await this.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,initiator_subject_id,authorized_subject_id,request_id)
      VALUES($1,$2,'TENANT_PURGE','PENDING','CHECK_CHILDREN',$3,$4,$5)`,
    [workflow.id,workflow.tenantId,workflow.initiatorSubjectId,workflow.authorizedSubjectId,workflow.requestId ?? null]);
    await this.query(`INSERT INTO foundation.tenant_purge_workflow(workflow_id,tenant_id,confirmation_id,initiator_subject_id,
      initiator_session_ref,authorized_subject_id,module_hooks,expected_tenant_version,state,step,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'PENDING','CHECK_CHILDREN',$9,$9)`,
    [workflow.id,workflow.tenantId,confirmationId,workflow.initiatorSubjectId,workflow.initiatorSessionRef,
      workflow.authorizedSubjectId,JSON.stringify(workflow.moduleHooks),workflow.expectedTenantVersion,workflow.createdAt]);
    const consumed = await this.query(`UPDATE foundation.tenant_purge_confirmation SET consumed_workflow_id=$2
      WHERE id=$1 AND consumed_workflow_id IS NULL AND expires_at>clock_timestamp()`, [confirmationId,workflow.id]);
    if (consumed.rowCount !== 1) throw new TenantError('CONFLICT');
    return { status: 'CREATED', workflowId: workflow.id, tenantId: workflow.tenantId,
      expectedTenantVersion: workflow.expectedTenantVersion };
  }

  async getWorkflow(workflowId: string): Promise<TenantPurgeWorkflow | null> {
    const result = await this.query<WorkflowRow>(`SELECT workflow_id,tenant_id,initiator_subject_id,initiator_session_ref,authorized_subject_id,
      confirmation_id,module_hooks,expected_tenant_version,state,step,resume_step,security_intent_id,cursor,attempt,owner,lease_until,version,created_at,updated_at
      FROM foundation.tenant_purge_workflow WHERE workflow_id=$1`, [validId(workflowId)]);
    const row = result.rows[0];
    if (!row) return null;
    return { id: row.workflow_id, tenantId: row.tenant_id, initiatorSubjectId: row.initiator_subject_id,
      initiatorSessionRef: row.initiator_session_ref, authorizedSubjectId: row.authorized_subject_id,
      confirmationId: row.confirmation_id, moduleHooks: hydrateHooks(row.module_hooks), expectedTenantVersion: row.expected_tenant_version,
      state: row.state, step: row.step, resumeStep: row.resume_step, securityIntentId: row.security_intent_id, cursor: row.cursor, attempt: row.attempt, owner: row.owner,
      leaseUntil: row.lease_until === null ? null : iso(row.lease_until), version: Number(row.version),
      createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
  }

  async bindSecurityIntent(workflowId: string, intentId: string): Promise<void> {
    const result = await this.query(`UPDATE foundation.tenant_purge_workflow SET security_intent_id=$2,version=version+1,updated_at=clock_timestamp()
      WHERE workflow_id=$1 AND (security_intent_id IS NULL OR security_intent_id=$2) AND state='PENDING'`, [validId(workflowId),validId(intentId)]);
    if (result.rowCount !== 1) throw new TenantError('CONFLICT');
  }

  async startPurge(workflowId: string, tenantId: string, expectedTenantVersion: number, securityIntentId: string, startedAt: string): Promise<void> {
    const job = await this.query<{ state: string; step: string; tenant_id: string; expected_tenant_version: number; security_intent_id: string | null }>(
      'SELECT state,step,tenant_id,expected_tenant_version,security_intent_id FROM foundation.tenant_purge_workflow WHERE workflow_id=$1 FOR UPDATE', [workflowId]);
    if (!job.rows[0] || job.rows[0].tenant_id !== tenantId || job.rows[0].expected_tenant_version !== expectedTenantVersion
      || job.rows[0].security_intent_id !== securityIntentId || job.rows[0].state !== 'PENDING' || job.rows[0].step !== 'CHECK_CHILDREN') throw new TenantError('CONFLICT');
    const updated = await this.query(`UPDATE foundation.tenant SET local_state='PURGING',version=version+1
      WHERE id=$1 AND local_state='ARCHIVED' AND version=$2`, [tenantId,expectedTenantVersion]);
    if (updated.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    await this.query(`INSERT INTO foundation.security_freeze(tenant_id,mode,purge_workflow_id)
      VALUES($1,'ALL_FROZEN',$2) ON CONFLICT(tenant_id) DO NOTHING`, [tenantId,workflowId]);
    const freeze = await this.query<{ mode: string; migration_id: string | null; purge_workflow_id: string | null }>(
      'SELECT mode,migration_id,purge_workflow_id FROM foundation.security_freeze WHERE tenant_id=$1 FOR UPDATE', [tenantId]);
    if (freeze.rows[0]?.mode !== 'ALL_FROZEN' || freeze.rows[0].migration_id !== null || freeze.rows[0].purge_workflow_id !== workflowId) {
      throw new TenantError('TENANT_FROZEN');
    }
    const nextJob = await this.query(`UPDATE foundation.tenant_purge_workflow SET state='RUNNING',step='MODULE_HOOKS',version=version+1,updated_at=GREATEST(updated_at,$2::timestamptz)
      WHERE workflow_id=$1 AND state='PENDING' AND step='CHECK_CHILDREN'`, [workflowId,startedAt]);
    if (nextJob.rowCount !== 1) throw new TenantError('CONFLICT');
    const nextWorkflow = await this.query(`UPDATE foundation.workflow SET state='RUNNING',step='MODULE_HOOKS'
      WHERE id=$1 AND tenant_id=$2 AND type='TENANT_PURGE' AND state='PENDING'`, [workflowId,tenantId]);
    if (nextWorkflow.rowCount !== 1) throw new TenantError('CONFLICT');
    await this.query(`INSERT INTO foundation.tenant_purge_secret_snapshot(
        workflow_id,tenant_id,owner_kind,owner_id,owner_slot,source_provider_id,secret_ref)
      SELECT $1,$2,'CONFIG_NODE',b.owner_id,b.owner_slot,NULL,b.secret_ref
        FROM foundation.secret_binding b JOIN foundation.config_node n ON n.id=b.owner_id
        JOIN foundation.config_scope s ON s.id=n.scope_id
        WHERE b.owner_kind='CONFIG_NODE' AND s.tenant_id=$2
      UNION ALL
      SELECT $1,$2,'THIRD_PARTY_MAPPING',b.owner_id,b.owner_slot,NULL,b.secret_ref
        FROM foundation.secret_binding b JOIN foundation.third_party_tenant_mapping m ON m.id=b.owner_id
        WHERE b.owner_kind='THIRD_PARTY_MAPPING' AND m.tenant_id=$2
      UNION ALL
      SELECT $1,$2,'PROVISIONING_RUNTIME',r.workflow_id,r.step || ':' || r.sequence::text,r.provider_id,r.runtime_secret_ref
        FROM foundation.provisioning_resource r
        WHERE r.tenant_id=$2 AND r.runtime_secret_ref IS NOT NULL`, [workflowId,tenantId]);

    // 专库密码可能挂在由本次开通创建的DATASOURCE_SOURCE上；只有与当前完成计划、VERIFY凭据和全部活动route一致时才纳入删除快照。
    const verified = await this.query<{ workflow_id: string; plan_version: number | string; provider_id: string;
      target_kind: string; resource_ref: string | null; ownership: string | null; receipt_ref: string | null }>(`
      SELECT r.workflow_id,r.plan_version,r.provider_id,r.target_kind,r.resource_ref,r.ownership,r.receipt_ref
      FROM foundation.provisioning_resource r
      JOIN foundation.tenant t ON t.id=r.tenant_id AND t.isolation_mode='DEDICATED'
      JOIN foundation.workflow w ON w.id=r.workflow_id AND w.tenant_id=r.tenant_id AND w.plan_version=r.plan_version
      JOIN foundation.provisioning_plan_current pc ON pc.tenant_id=r.tenant_id AND pc.version=r.plan_version
      WHERE r.tenant_id=$1 AND w.type='PROVISION' AND w.state='COMPLETE' AND r.step='VERIFY'
        AND r.status='VERIFIED' AND r.outcome='CONFIRMED'
      ORDER BY r.plan_version DESC,r.sequence DESC LIMIT 2`,[tenantId]);
    const proof = verified.rows[0];
    const planVersion = proof ? Number(proof.plan_version) : NaN;
    if (verified.rows.length === 1 && proof?.target_kind === 'CREATE_NEW' && proof.ownership === 'CREATED_BY_JOB'
      && proof.resource_ref && proof.receipt_ref && Number.isSafeInteger(planVersion) && planVersion >= 1) {
      const sourceId = `source-${createHash('sha256').update(`${proof.workflow_id}\0${planVersion}`).digest('hex').slice(0,32)}`;
      const activeRoutes = await this.query<{ binding_version: number | string; route_binding_version: number | string | null;
        source_id: string | null; source_state: string | null }>(`
        SELECT b.version AS binding_version,r.binding_version AS route_binding_version,r.source_id,s.state AS source_state
        FROM foundation.datasource_binding b LEFT JOIN foundation.data_route r ON r.binding_id=b.id
        LEFT JOIN foundation.registry_node s ON s.category='DATASOURCE' AND s.id=r.source_id
        WHERE b.tenant_id=$1 AND b.state='ACTIVE' ORDER BY b.id`,[tenantId]);
      const routesOwned = activeRoutes.rows.length > 0 && activeRoutes.rows.every(route =>
        Number(route.binding_version) === Number(route.route_binding_version) && route.source_id === sourceId && route.source_state === 'ACTIVE');
      const shared = await this.query<{ shared: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id
        WHERE b.tenant_id<>$1 AND b.state='ACTIVE' AND r.source_id=$2
      ) AS shared`,[tenantId,sourceId]);
      if (routesOwned && shared.rows[0]?.shared === false) {
        const sourceSecrets = await this.query<{ owner_slot: string; secret_ref: string }>(`
          SELECT owner_slot,secret_ref FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id=$1
          ORDER BY owner_slot`,[sourceId]);
        for (const secret of sourceSecrets.rows) {
          await this.query(`INSERT INTO foundation.tenant_purge_secret_snapshot(
            workflow_id,tenant_id,owner_kind,owner_id,owner_slot,source_provider_id,secret_ref)
            VALUES($1,$2,'PROVISIONING_DATASOURCE_SOURCE',$3,$4,$5,$6)`,
          [workflowId,tenantId,sourceId,secret.owner_slot,proof.provider_id,secret.secret_ref]);
        }
      }
    }
  }
}

function validId(value: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 || value.trim() !== value) throw new TenantError('INVALID_INPUT');
  return value;
}

function iso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TenantError('CONFLICT');
  return date.toISOString();
}

function assertRecord(record: TenantLifecycleRecord): void {
  if (!record || !validId(record.tenantId) || !validId(record.archivedBy ?? '') || !Number.isSafeInteger(record.version)
    || record.version < 2 || !Number.isFinite(Date.parse(record.archivedAt ?? '')) || !Number.isFinite(Date.parse(record.purgeEligibleAt ?? ''))
    || Date.parse(record.purgeEligibleAt!) < Date.parse(record.archivedAt!)) throw new TenantError('INVALID_INPUT');
}

function assertConfirmation(confirmation: PurgeConfirmation): void {
  if (!confirmation || !validId(confirmation.id) || !validId(confirmation.tenantId) || !validId(confirmation.actorSubjectId)
    || !validId(confirmation.actorSessionRef) || !Number.isSafeInteger(confirmation.expectedTenantVersion)
    || confirmation.expectedTenantVersion < 1 || !Number.isFinite(Date.parse(confirmation.expiresAt))
    || confirmation.consumedWorkflowId !== null) throw new TenantError('INVALID_INPUT');
}

function assertWorkflow(workflow: CreateTenantPurgeWorkflow): void {
  if (!workflow || !validId(workflow.id) || workflow.id.length > 80 || !validId(workflow.tenantId) || !validId(workflow.initiatorSubjectId)
    || !validId(workflow.initiatorSessionRef) || !validId(workflow.authorizedSubjectId) || !validId(workflow.confirmationId)
    || !Number.isSafeInteger(workflow.expectedTenantVersion) || workflow.expectedTenantVersion < 1
    || !Array.isArray(workflow.moduleHooks) || workflow.moduleHooks.length > 256
    || !workflow.moduleHooks.every(hook => hook && validId(hook.id) && hook.id.length <= 140 && validId(hook.providerId))
    || new Set(workflow.moduleHooks.map(hook => hook.id)).size !== workflow.moduleHooks.length
    || !Number.isFinite(Date.parse(workflow.createdAt))) throw new TenantError('INVALID_INPUT');
}

function hydrateHooks(value: unknown): TenantPurgeWorkflow['moduleHooks'] {
  if (!Array.isArray(value) || value.length > 256 || !value.every(hook => typeof hook === 'object' && hook !== null
    && !Array.isArray(hook) && 'id' in hook && 'providerId' in hook
    && validId(String(hook.id)) && String(hook.id).length <= 140 && validId(String(hook.providerId)))) throw new TenantError('CONFLICT');
  const hooks = value.map(hook => ({ id: String(hook.id), providerId: String(hook.providerId) }));
  if (new Set(hooks.map(hook => hook.id)).size !== hooks.length) throw new TenantError('CONFLICT');
  return Object.freeze(hooks.map(hook => Object.freeze(hook)));
}

function hydrateConfirmation(row: ConfirmationRow): PurgeConfirmation {
  return { id: row.id, tenantId: row.tenant_id, actorSubjectId: row.actor_subject_id, actorSessionRef: row.actor_session_ref,
    expectedTenantVersion: row.expected_tenant_version, expiresAt: iso(row.expires_at), consumedWorkflowId: row.consumed_workflow_id };
}
