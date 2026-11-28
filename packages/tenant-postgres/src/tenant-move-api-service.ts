import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { TenantApiHandlerMap } from '@ts-foundation/tenant-contracts';
import type { TenantContext, TenantMovePlan, TenantMoveService, Clock, GrantExpansionApprovalPolicy, IdentityRevalidator } from '@ts-foundation/tenant-core';
import { calculateTenantMoveImpact, TenantError, TenantMoveService as CoreTenantMoveService } from '@ts-foundation/tenant-core';
import { TREE_LOCK } from './tree-lock.js';
import { PgTenantMoveImpactRepository } from './tenant-move-impact-repository.js';
import type { TransactionQuery } from './tenant-repository.js';
import { PgUnitOfWork } from './uow.js';
import { PgManagementPolicy } from './management-policy.js';
import { PgSecurityChangeCoordinator } from './security-change-coordinator.js';
import { TenantMovePlanHasher } from './tenant-move-plan-hasher.js';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';

export interface PgTenantMoveApiFactoryOptions {
  readonly clock: Clock;
  readonly grantExpansionApproval: GrantExpansionApprovalPolicy;
  readonly lockTimeoutMs?: number;
  readonly identityRevalidator?: IdentityRevalidator;
  readonly previewTtlMs?: number;
  readonly nextId?: () => string;
}

/** 固定装配迁移安全边界；低层 coordinator 和事务回调不进入公开 API。 */
export function createPgTenantMoveApiService(pool: Pool, options: PgTenantMoveApiFactoryOptions): PgTenantMoveApiService {
  if (!options?.clock || typeof options.clock.now !== 'function' ||
      !options.grantExpansionApproval || typeof options.grantExpansionApproval.assertGrantExpansionPreapproved !== 'function' ||
      options.identityRevalidator !== undefined && typeof options.identityRevalidator !== 'function') {
    throw new TenantError('INVALID_INPUT');
  }
  const moves = new CoreTenantMoveService({
    uow: new PgUnitOfWork(pool, options.identityRevalidator, options.lockTimeoutMs),
    authorization: new PgManagementPolicy(pool, options.identityRevalidator),
    hasher: new TenantMovePlanHasher(),
    clock: options.clock,
    securityChanges: new PgSecurityChangeCoordinator(pool, {
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
      ...(options.identityRevalidator === undefined ? {} : { identityRevalidator: options.identityRevalidator }),
    }),
    grantExpansionApproval: options.grantExpansionApproval,
    nextId: options.nextId ?? randomUUID,
  });
  return new PgTenantMoveApiService(pool, moves, options.clock,
    options.previewTtlMs === undefined ? {} : { ttlMs: options.previewTtlMs });
}

export interface TenantMovePreviewDto {
  readonly sourceTenantId: string;
  readonly targetParentId: string;
  readonly movedTenantCount: number;
  readonly planHash: string;
  readonly treeVersion: number;
  readonly expiresAt: string;
  readonly grantExpansion: readonly AccessGrantDto[];
  readonly grantLoss: readonly AccessGrantDto[];
  readonly configurationChanges: readonly TenantMoveConfigChangeDto[];
  readonly administratorChanges: readonly TenantMoveAdministratorChangeDto[];
  readonly requestId: string;
}

export type TenantMoveExecutionOutcome =
  | { readonly status: 200; readonly body: Record<string, unknown> }
  | { readonly status: 202; readonly body: Record<string, unknown> };

export interface TenantMoveConfigChangeDto {
  readonly tenantId: string;
  readonly namespace: string;
  readonly key: string;
  readonly before: { readonly scope: 'NONE' | 'PLATFORM' | 'TENANT'; readonly sourceTenantId: string | null; readonly secretConfigured: boolean };
  readonly after: { readonly scope: 'NONE' | 'PLATFORM' | 'TENANT'; readonly sourceTenantId: string | null; readonly secretConfigured: boolean };
}

export interface TenantMoveAdministratorChangeDto {
  readonly id: string;
  readonly subjectId: string;
  readonly scopeTenantId: string;
  readonly actions: readonly string[];
  readonly direction: 'EXPANDS' | 'CONTRACTS';
  readonly affectedTenantCount: number;
}

export interface AccessGrantDto {
  readonly id: string;
  readonly subjectId: string;
  readonly targetTenantId: string;
  readonly resource: string;
  readonly actions: readonly string[];
  readonly includeDescendants: boolean;
  readonly expiresAt: string;
  readonly state: 'ACTIVE' | 'REVOKED';
  readonly version: number;
}

interface GrantRow {
  id: string; subject_id: string; target_tenant_id: string; resource: string; actions: string[];
  include_descendants: boolean; expires_at: Date | string; state: 'ACTIVE' | 'REVOKED'; version: number | string;
}

export type TenantMovePreviewApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, 'post_api_v1_tenants_tenantId_move_previews'>;
export type TenantMoveExecutionApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, 'post_api_v1_tenants_tenantId_move'>;

/** Short-lived, actor-bound preview handles backed by PostgreSQL rather than process memory. */
export class PgTenantMoveApiService {
  private readonly ttlMs: number;

  constructor(private readonly pool: Pool, private readonly moves: TenantMoveService,
    private readonly clock: Clock, options: { readonly ttlMs?: number } = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs < 1_000 || this.ttlMs > 15 * 60_000) throw new TenantError('INVALID_INPUT');
  }

  async preview(actor: TenantContext, sourceTenantId: string, targetParentId: string,
    idempotencyKey: string, requestId: string): Promise<TenantMovePreviewDto> {
    assertTrustedContext(actor);
    assertText(sourceTenantId, 200); assertText(targetParentId, 200);
    assertText(idempotencyKey, 200); assertText(requestId, 200);
    const now = Date.parse(this.clock.now());
    if (!Number.isFinite(now)) throw new TenantError('CONFLICT');
    const keyHash = digest(`${actor.subjectId}\0${idempotencyKey}`);
    const inputHash = digest(JSON.stringify({ version: 1, sourceTenantId, targetParentId }));
    const existing = (await this.pool.query<{ actor_session_ref:string; preview_input_hash:string; plan_hash:string;
      plan_snapshot:TenantMovePlan; grant_summary:GrantSummary; request_id:string; expires_at:Date|string }>(`SELECT actor_session_ref,
        preview_input_hash,plan_hash,plan_snapshot,grant_summary,request_id,expires_at FROM foundation.tenant_move_preview
        WHERE actor_subject_id=$1 AND preview_key_hash=$2`,[actor.subjectId,keyHash])).rows[0];
    if (existing) return this.replayPreview(actor,existing,inputHash,now);
    // Core先在当前身份和权限下重新计算快照；HTTP字段不能代替授权。
    const plan = await this.moves.preview(actor, { sourceId: sourceTenantId, newParentId: targetParentId });
    const grants = await this.loadGrantSummary(plan);
    const expiresAt = new Date(now + this.ttlMs).toISOString();
    const id = randomUUID();
    const saved = await this.pool.connect();
    try {
      await saved.query('BEGIN');
      await assertPlanInputsCurrent(saved,plan);
      await saved.query(`INSERT INTO foundation.tenant_move_preview
        (id,source_tenant_id,target_parent_id,actor_subject_id,actor_session_ref,preview_key_hash,preview_input_hash,
         plan_hash,plan_snapshot,grant_summary,request_id,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12)
        ON CONFLICT(actor_subject_id,preview_key_hash) DO NOTHING`, [id,sourceTenantId,targetParentId,actor.subjectId,actor.sessionRef,
        keyHash,inputHash,plan.planHash,JSON.stringify(plan),JSON.stringify(grants),requestId,expiresAt]);
      const row = (await saved.query<{ source_tenant_id: string; target_parent_id: string; actor_session_ref: string;
        preview_input_hash: string; plan_hash: string; plan_snapshot: TenantMovePlan; grant_summary: GrantSummary;
        request_id: string; expires_at: Date | string }>(`SELECT source_tenant_id,target_parent_id,actor_session_ref,
          preview_input_hash,plan_hash,plan_snapshot,grant_summary,request_id,expires_at
        FROM foundation.tenant_move_preview WHERE actor_subject_id=$1 AND preview_key_hash=$2 FOR UPDATE`, [actor.subjectId,keyHash])).rows[0];
      if (!row) throw new TenantError('CONFLICT');
      await saved.query('COMMIT');
      return this.replayPreview(actor,row,inputHash,now);
    } catch (error) {
      try { await saved.query('ROLLBACK'); } catch { /* connection release below */ }
      throw error;
    } finally { saved.release(); }
  }

  private async replayPreview(actor:TenantContext,row:{ actor_session_ref:string; preview_input_hash:string; plan_hash:string;
    plan_snapshot:TenantMovePlan; grant_summary:GrantSummary; request_id:string; expires_at:Date|string },inputHash:string,now:number):Promise<TenantMovePreviewDto> {
    if(row.actor_session_ref!==actor.sessionRef||row.preview_input_hash!==inputHash||row.plan_snapshot.planHash!==row.plan_hash) {
      throw new TenantError('VERSION_CONFLICT');
    }
    const expiresAt=new Date(row.expires_at).toISOString();
    if(Date.parse(expiresAt)<=now) throw new TenantError('VERSION_CONFLICT');
    await this.moves.authorizePreviewReplay(actor,row.plan_snapshot);
    return previewDto(row.plan_snapshot,row.grant_summary,expiresAt,row.request_id);
  }

  async execute(actor: TenantContext, sourceTenantId: string, targetParentId: string, planHash: string,
    expectedVersion: number, idempotencyKey: string, requestId: string): Promise<TenantMoveExecutionOutcome> {
    assertTrustedContext(actor);
    assertText(sourceTenantId, 200); assertText(targetParentId, 200); assertText(idempotencyKey, 200); assertText(requestId, 200);
    if (!/^[a-f0-9]{64}$/.test(planHash) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new TenantError('INVALID_INPUT');
    const inputHash = digest(JSON.stringify({ version:1,sourceTenantId,targetParentId,planHash,expectedVersion }));
    const keyHash = digest(`${actor.subjectId}\0${idempotencyKey}`);
    const claim = await this.claimExecution(actor,sourceTenantId,targetParentId,planHash,expectedVersion,keyHash,inputHash,requestId);
    if (claim.kind === 'COMPLETE') {
      return { status:200,body:claim.result };
    }
    if (claim.kind === 'PENDING') {
      if (!claim.intentId) throw new TenantError('CONFLICT');
      const result = await this.moves.resume(actor,claim.intentId,claim.requestId);
      return this.finishExecution(claim.id,claim.owner,result.intentId,claim.requestId,result.status);
    }
    try {
      const result = await this.moves.execute(actor,claim.plan,planHash,claim.requestId);
      return this.finishExecution(claim.id,claim.owner,result.intentId,claim.requestId,result.status);
    } catch (error) {
      const pending = await this.findIntent(claim.plan);
      if (pending) await this.persistPending(claim.id,claim.owner,pending);
      else await this.releaseClaim(claim.id,claim.owner);
      throw error;
    }
  }

  private async claimExecution(actor: TenantContext, sourceId: string, targetParentId: string, planHash: string,
    expectedVersion: number, keyHash: string, inputHash: string, requestId: string): Promise<
      | { readonly kind:'START'; readonly id:string; readonly owner:string; readonly plan:TenantMovePlan; readonly requestId:string }
      | { readonly kind:'PENDING'; readonly id:string; readonly owner:string; readonly intentId:string; readonly requestId:string }
      | { readonly kind:'COMPLETE'; readonly id:string; readonly intentId:string; readonly requestId:string; readonly result:Record<string,unknown> }> {
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row=(await client.query<{ id:string; plan_snapshot:TenantMovePlan; state:string; execution_key_hash:string|null;
        execution_input_hash:string|null; execution_request_id:string|null; intent_id:string|null; execution_result:Record<string,unknown>|null;
        lease_valid:boolean|null; expired:boolean }>(`SELECT p.id,p.plan_snapshot,p.state,p.execution_key_hash,p.execution_input_hash,p.execution_request_id,
          p.intent_id,p.execution_result,p.lease_until>clock_timestamp() AS lease_valid,p.expires_at<=clock_timestamp() AS expired
        FROM foundation.tenant_move_preview p WHERE p.source_tenant_id=$1 AND p.target_parent_id=$2 AND p.plan_hash=$3
          AND p.actor_subject_id=$4 AND p.actor_session_ref=$5 FOR UPDATE`,[sourceId,targetParentId,planHash,actor.subjectId,actor.sessionRef])).rows[0];
      if (!row || row.plan_snapshot.planHash!==planHash || row.plan_snapshot.sourceVersion!==expectedVersion) throw new TenantError('NOT_FOUND');
      if (row.execution_key_hash && (row.execution_key_hash!==keyHash || row.execution_input_hash!==inputHash)) throw new TenantError('VERSION_CONFLICT');
      const savedRequestId=row.execution_request_id ?? requestId;
      if (row.state==='COMPLETE') {
        if (!row.intent_id || !row.execution_result) throw new TenantError('CONFLICT');
        await client.query('COMMIT');
        return { kind:'COMPLETE',id:row.id,intentId:row.intent_id,requestId:savedRequestId,result:row.execution_result };
      }
      if (row.state==='PENDING') {
        if (!row.intent_id) throw new TenantError('CONFLICT');
        await client.query('COMMIT');
        return { kind:'PENDING',id:row.id,owner:'',intentId:row.intent_id,requestId:savedRequestId };
      }
      if (row.state==='PREVIEWED' && row.expired) throw new TenantError('VERSION_CONFLICT');
      if (row.state==='STARTING' && row.lease_valid) throw new TenantError('RETRYABLE_CONFLICT');
      const persisted=(await client.query<{ intent_id:string }>(`SELECT intent_id FROM foundation.tenant_move_command
        WHERE plan_hash=$1 AND source_version=$2 ORDER BY created_at,intent_id LIMIT 1`,[planHash,expectedVersion])).rows[0];
      if (persisted) {
        await client.query(`UPDATE foundation.tenant_move_preview SET state='PENDING',execution_key_hash=$2,execution_input_hash=$3,
          execution_request_id=COALESCE(execution_request_id,$4),intent_id=$5,execution_owner=NULL,lease_until=NULL,updated_at=clock_timestamp()
          WHERE id=$1`,[row.id,keyHash,inputHash,requestId,persisted.intent_id]);
        await client.query('COMMIT');
        return { kind:'PENDING',id:row.id,owner:'',intentId:persisted.intent_id,requestId:savedRequestId };
      }
      const owner=randomUUID();
      await client.query(`UPDATE foundation.tenant_move_preview SET state='STARTING',execution_key_hash=$2,execution_input_hash=$3,
        execution_request_id=COALESCE(execution_request_id,$4),execution_owner=$5,lease_until=clock_timestamp()+interval '30 seconds',updated_at=clock_timestamp()
        WHERE id=$1`,[row.id,keyHash,inputHash,requestId,owner]);
      await client.query('COMMIT');
      return { kind:'START',id:row.id,owner,plan:row.plan_snapshot,requestId:savedRequestId };
    } catch(error) { try { await client.query('ROLLBACK'); } catch { /* release broken connection below */ } throw error; }
    finally { client.release(); }
  }

  private async finishExecution(id:string, owner:string, intentId:string, requestId:string, state:'PENDING'|'COMPLETE'):Promise<TenantMoveExecutionOutcome> {
    if (state==='PENDING') {
      if (owner) await this.persistPending(id,owner,intentId);
      return { status:202,body:{ id:intentId,state:'PENDING',version:1,requestId,attempt:0,step:'SECURITY_DRAIN',type:'TENANT_MOVE' } };
    }
    const result=await this.loadTenantDto(id);
    // STARTING只能由仍持有有效lease的owner收尾；PENDING恢复路径没有worker lease，依靠状态CAS防止重复收尾。
    const updated=owner
      ? await this.pool.query(`UPDATE foundation.tenant_move_preview SET state='COMPLETE',intent_id=$2,execution_result=$3::jsonb,
          execution_owner=NULL,lease_until=NULL,updated_at=clock_timestamp()
          WHERE id=$1 AND state='STARTING' AND execution_owner=$4 AND lease_until>clock_timestamp()`,
        [id,intentId,JSON.stringify(result),owner])
      : await this.pool.query(`UPDATE foundation.tenant_move_preview SET state='COMPLETE',intent_id=$2,execution_result=$3::jsonb,
          execution_owner=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND state='PENDING'`,
        [id,intentId,JSON.stringify(result)]);
    if (updated.rowCount!==1) throw new TenantError('VERSION_CONFLICT');
    return { status:200,body:result };
  }

  private async loadTenantDto(previewId:string):Promise<Record<string,unknown>> {
    const row=(await this.pool.query<{ id:string; parent_id:string|null; name:string; description:string; order_key:string;
      local_state:string; provisioning_state:string; isolation_mode:string; version:number|string; effective_active:boolean; leaf:boolean }>(`SELECT t.id,t.parent_id,t.name,t.description,t.order_key,
        t.local_state,t.provisioning_state,t.isolation_mode,t.version,
        NOT EXISTS(SELECT 1 FROM foundation.tenant_closure c JOIN foundation.tenant a ON a.id=c.ancestor_id
          WHERE c.descendant_id=t.id AND (a.local_state<>'ACTIVE' OR a.provisioning_state<>'READY')) AS effective_active,
        NOT EXISTS(SELECT 1 FROM foundation.tenant child WHERE child.parent_id=t.id) AS leaf
        FROM foundation.tenant_move_preview p JOIN foundation.tenant t ON t.id=p.source_tenant_id WHERE p.id=$1`,[previewId])).rows[0];
    if(!row) throw new TenantError('NOT_FOUND');
    const version=Number(row.version); if(!Number.isSafeInteger(version)||version<1) throw new TenantError('CONFLICT');
    return { id:row.id,parentId:row.parent_id,name:row.name,description:row.description,orderKey:row.order_key,localState:row.local_state,
      provisioningState:row.provisioning_state==='PROVISIONING'?'RUNNING':row.provisioning_state,isolationMode:row.isolation_mode,
      version,effectiveActive:row.effective_active,leaf:row.leaf };
  }

  private async findIntent(plan:TenantMovePlan):Promise<string|null> {
    const row=(await this.pool.query<{ intent_id:string }>(`SELECT intent_id FROM foundation.tenant_move_command WHERE plan_hash=$1
      AND source_version=$2 ORDER BY created_at,intent_id LIMIT 1`,[plan.planHash,plan.sourceVersion])).rows[0];
    return row?.intent_id ?? null;
  }
  private async persistPending(id:string,owner:string,intentId:string):Promise<void> {
    const result=await this.pool.query(`UPDATE foundation.tenant_move_preview SET state='PENDING',intent_id=$3,execution_owner=NULL,
      lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND state='STARTING' AND execution_owner=$2
        AND lease_until>clock_timestamp()`,[id,owner,intentId]);
    if(result.rowCount!==1) throw new TenantError('VERSION_CONFLICT');
  }
  private async releaseClaim(id:string,owner:string):Promise<void> {
    await this.pool.query(`UPDATE foundation.tenant_move_preview SET state='PREVIEWED',execution_owner=NULL,lease_until=NULL,
      updated_at=clock_timestamp() WHERE id=$1 AND state='STARTING' AND execution_owner=$2
        AND lease_until>clock_timestamp()`,[id,owner]);
  }

  private async loadGrantSummary(plan: TenantMovePlan): Promise<GrantSummary> {
    const addedIds = [...new Set(plan.grantDelta.added.map(item => item.grantId))];
    const removedIds = [...new Set(plan.grantDelta.removed.map(item => item.grantId))];
    const ids = [...new Set([...addedIds, ...removedIds])];
    if (ids.length === 0) return { expansion: [], loss: [] };
    const result = await this.pool.query<GrantRow>(`SELECT id,subject_id,target_tenant_id,resource,actions,include_descendants,
      expires_at,state,version FROM foundation.access_grant WHERE id=ANY($1::text[])`, [ids]);
    const byId = new Map(result.rows.map(row => [row.id, mapGrant(row)]));
    const versions = new Map(plan.grantVersions.map(item => [item.id,item.version]));
    if (ids.some(id => !byId.has(id) || byId.get(id)?.version !== versions.get(id))) throw new TenantError('VERSION_CONFLICT');
    return { expansion: addedIds.map(id => byId.get(id)!), loss: removedIds.map(id => byId.get(id)!) };
  }
}

/** 同时校验租户树与迁移相关授权快照，并持有写锁直到预览持久化提交。 */
async function assertPlanInputsCurrent(client: PoolClient, plan: TenantMovePlan): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1,$2)',[...TREE_LOCK]);
  const tree = (await client.query<{version:number|string}>(
    'SELECT version FROM foundation.tree_version WHERE singleton=true FOR SHARE')).rows[0];
  if (!tree || Number(tree.version)!==plan.treeVersion) throw new TenantError('VERSION_CONFLICT');
  const tenants = await client.query<{id:string;version:number|string}>(
    'SELECT id,version FROM foundation.tenant WHERE id=ANY($1::text[]) FOR SHARE',[[plan.sourceId,plan.newParentId]]);
  const tenantVersions = new Map(tenants.rows.map(row=>[row.id,Number(row.version)]));
  if (tenantVersions.get(plan.sourceId)!==plan.sourceVersion || tenantVersions.get(plan.newParentId)!==plan.targetVersion) {
    throw new TenantError('VERSION_CONFLICT');
  }
  const grantTargets = (await client.query<{id:string}>(`SELECT DISTINCT ancestor_id AS id FROM foundation.tenant_closure
    WHERE (descendant_id=$1 AND depth>0) OR descendant_id=$2 ORDER BY id`,[plan.sourceId,plan.newParentId])).rows.map(row=>row.id);
  const grants = await client.query<{id:string;version:number|string}>(`SELECT id,version FROM foundation.access_grant
    WHERE state='ACTIVE' AND include_descendants AND valid_from<=$2 AND expires_at>$2
      AND target_tenant_id=ANY($1::text[]) ORDER BY id`,[grantTargets,plan.evaluatedAt]);
  const grantVersions = new Map(grants.rows.map(row=>[row.id,Number(row.version)]));
  if (grantVersions.size!==plan.grantVersions.length || plan.grantVersions.some(grant=>grantVersions.get(grant.id)!==grant.version)) {
    throw new TenantError('VERSION_CONFLICT');
  }
  const transactionQuery: TransactionQuery = async <R extends QueryResultRow>(sql:string, values?:unknown[]) => client.query<R>(sql,values);
  const impactData = await new PgTenantMoveImpactRepository(transactionQuery).load({
    sourceId:plan.sourceId,targetParentId:plan.newParentId,movedTenantIds:plan.movedTenantIds,
  });
  if (JSON.stringify(calculateTenantMoveImpact(plan.movedTenantIds,impactData))!==JSON.stringify(plan.impact)) {
    throw new TenantError('VERSION_CONFLICT');
  }
}

export function createTenantMovePreviewApiHandlers(service: PgTenantMoveApiService): TenantMovePreviewApiHandlers {
  return {
    post_api_v1_tenants_tenantId_move_previews: async invocation => ({
      status: 200,
      body: await service.preview(invocation.actor, invocation.path.tenantId, invocation.body.targetParentId,
        invocation.headers['Idempotency-Key'], invocation.requestId),
    }),
  } satisfies TenantMovePreviewApiHandlers;
}

export function createTenantMoveExecutionApiHandlers(service: PgTenantMoveApiService): TenantMoveExecutionApiHandlers {
  return {
    post_api_v1_tenants_tenantId_move: async invocation => service.execute(invocation.actor,invocation.path.tenantId,
      invocation.body.targetParentId,invocation.body.planHash,invocation.body.expectedVersion,
      invocation.headers['Idempotency-Key'],invocation.requestId),
  } satisfies TenantMoveExecutionApiHandlers;
}

interface GrantSummary { readonly expansion: readonly AccessGrantDto[]; readonly loss: readonly AccessGrantDto[]; }
function previewDto(plan: TenantMovePlan, grants: GrantSummary, expiresAt: string, requestId: string): TenantMovePreviewDto {
  return { sourceTenantId: plan.sourceId, targetParentId: plan.newParentId, movedTenantCount: plan.movedTenantIds.length, planHash: plan.planHash,
    treeVersion: plan.treeVersion, expiresAt, grantExpansion: grants.expansion, grantLoss: grants.loss,
    configurationChanges: plan.impact.configurationChanges.map(change => ({ tenantId: change.tenantId, namespace: change.namespace, key: change.key,
      before: { scope: change.before.scope, sourceTenantId: change.before.tenantId, secretConfigured: change.before.secretConfigured },
      after: { scope: change.after.scope, sourceTenantId: change.after.tenantId, secretConfigured: change.after.secretConfigured } })),
    administratorChanges: plan.impact.administratorChanges.map(change => ({ id: change.grantId, subjectId: change.subjectId,
      scopeTenantId: change.scopeTenantId, actions: change.actions, direction: change.direction, affectedTenantCount: change.affectedTenantCount })),
    requestId };
}
function mapGrant(row: GrantRow): AccessGrantDto {
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 1) throw new TenantError('CONFLICT');
  return { id: row.id, subjectId: row.subject_id, targetTenantId: row.target_tenant_id, resource: row.resource,
    actions: row.actions, includeDescendants: row.include_descendants, expiresAt: new Date(row.expires_at).toISOString(),
    state: row.state, version };
}
function assertText(value: unknown, max: number): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > max || value.trim() !== value) throw new TenantError('INVALID_INPUT');
}
function digest(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex'); }
