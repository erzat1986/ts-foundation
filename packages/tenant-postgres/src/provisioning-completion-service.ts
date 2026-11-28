import { createHash, randomUUID } from 'node:crypto';
import { TenantError } from '@ts-foundation/tenant-core';
import type { IdentityRevalidator, OpaqueSecretRef, ProvisioningExecutionLease, ProvisioningPlan, ProvisioningResource, ProvisioningRouteTarget, ResolvedRoute, TenantContext } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { Pool, QueryResultRow } from 'pg';
import { PgDatasourceBindingRepository } from './datasource-binding-repository.js';
import { PgManagementPolicy } from './management-policy.js';
import { PgProvisioningResourceRepository } from './provisioning-resource-repository.js';
import { PgRegistryRepository } from './registry-repository.js';
import { selectRouteSource } from './route-resolver.js';
import { PgSecretBindingRepository } from './secret-binding-repository.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { PgTenantRepository, type TransactionQuery } from './tenant-repository.js';
import { insertValidatedOutbox } from './outbox-event-writer.js';

export interface ProvisioningCompletionResult {
  readonly status: 'COMPLETE' | 'REPLAYED';
  readonly tenantId: string;
  readonly planVersion: number;
  readonly routes: readonly ResolvedRoute[];
}

interface WorkflowRow extends QueryResultRow {
  id: string; tenant_id: string; state: string; step: string; type: string; plan_version: string | number | null;
  authorized_subject_id: string | null; owner: string | null; attempt: number;
  lease_until: Date | string | null; lease_valid: boolean;
}
interface TenantRow extends QueryResultRow { id: string; parent_id: string | null; local_state: string; provisioning_state: string; version: number; }
interface PlanRow extends QueryResultRow {
  tenant_id: string; version: string | number; target_kind: ProvisioningPlan['targetKind']; provider_id: string;
  target_ref: string; migration_policy_id: string; routes: ProvisioningRouteTarget[];
}
interface RouteRow extends QueryResultRow { id: string; source_id: string; version: number; }

/** Performs first route publication and tenant READY transition under one security-barrier transaction. */
export class PgProvisioningCompletionService {
  private readonly barrier: PgSecurityBarrier;
  private readonly identityRevalidator: IdentityRevalidator | undefined;
  constructor(pool: Pool, options: { lockTimeoutMs?: number; identityRevalidator?: IdentityRevalidator } = {}) {
    this.barrier = new PgSecurityBarrier(pool, options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs });
    this.identityRevalidator = options.identityRevalidator;
  }

  async complete(actor: TenantContext, workflowId: string, expectedPlanVersion: number, lease: ProvisioningExecutionLease): Promise<ProvisioningCompletionResult> {
    assertTrustedContext(actor);
    if (!safeId(workflowId) || !Number.isSafeInteger(expectedPlanVersion) || expectedPlanVersion < 1) throw new TenantError('INVALID_INPUT');
    if (!lease || lease.id !== workflowId || !safeId(lease.owner) || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1) {
      throw new TenantError('INVALID_LEASE');
    }
    return this.barrier.withExclusiveTransaction(async query => {
      const candidate = await query<{ tenant_id: string }>('SELECT tenant_id FROM foundation.workflow WHERE id=$1', [workflowId]);
      const tenantId = candidate.rows[0]?.tenant_id;
      if (!tenantId) throw new TenantError('NOT_FOUND');

      // 继承租户树锁定顺序：先安全屏障，再租户树/租户行，再workflow，最后MODULE → DATASOURCE。
      const tenants = new PgTenantRepository(query);
      await tenants.lockTree();
      const lockedTenants = await query<TenantRow>(`SELECT t.id,t.parent_id,t.local_state,t.provisioning_state,t.version
        FROM foundation.tenant t JOIN foundation.tenant_closure c ON c.ancestor_id=t.id
        WHERE c.descendant_id=$1 ORDER BY t.id FOR UPDATE OF t`, [tenantId]);
      const target = lockedTenants.rows.find(row => row.id === tenantId);
      if (!target) throw new TenantError('NOT_FOUND');
      const workflow = (await query<WorkflowRow>(`SELECT id,tenant_id,type,state,step,plan_version,authorized_subject_id,owner,attempt,lease_until,
        lease_until>clock_timestamp() AS lease_valid FROM foundation.workflow WHERE id=$1 FOR UPDATE`, [workflowId])).rows[0];
      if (!workflow || workflow.tenant_id !== tenantId || workflow.type !== 'PROVISION') throw new TenantError('NOT_FOUND');
      if (workflow.authorized_subject_id !== actor.subjectId) throw new TenantError('FORBIDDEN');
      const management = new PgManagementPolicy(query, this.identityRevalidator);
      await management.checkManagement(actor, tenantId, 'tenant:provision');

      const planVersion = Number(workflow.plan_version);
      if (!Number.isSafeInteger(planVersion) || planVersion !== expectedPlanVersion) throw new TenantError('VERSION_CONFLICT');
      const planRow = (await query<PlanRow>(`SELECT p.tenant_id,p.version,p.target_kind,p.provider_id,p.target_ref,p.migration_policy_id,p.routes
        FROM foundation.provisioning_plan p JOIN foundation.provisioning_plan_current c ON c.tenant_id=p.tenant_id AND c.version=p.version
        WHERE p.tenant_id=$1 AND p.version=$2`, [tenantId, planVersion])).rows[0];
      if (!planRow || !Array.isArray(planRow.routes) || planRow.routes.length === 0) throw new TenantError('CONFLICT');
      const plan: ProvisioningPlan = { tenantId, version: planVersion, targetKind: planRow.target_kind,
        providerId: planRow.provider_id, targetRef: planRow.target_ref, migrationPolicyId: planRow.migration_policy_id,
        routes: planRow.routes, createdAt: '' };
      if (plan.providerId !== 'postgres') throw new TenantError('CONFLICT');
      await management.checkManagement(actor, tenantId, 'module-route:manage');
      const resource = await new PgProvisioningResourceRepository(query).getLatest(workflowId);
      if (!eligibleResource(resource, tenantId, plan)) throw new TenantError('CONFLICT');

      if (workflow.state === 'COMPLETE' && target.provisioning_state === 'READY') {
        const routes = await this.readPublishedRoutes(query, tenantId, plan.routes, stableId('source', workflowId, planVersion));
        return Object.freeze({ status: 'REPLAYED', tenantId, planVersion, routes: Object.freeze(routes) });
      }
      if (workflow.state !== 'RUNNING' || !workflow.owner || !workflow.lease_until || !workflow.lease_valid
        || workflow.owner !== lease.owner || workflow.attempt !== lease.attempt) {
        throw new TenantError('LEASE_LOST');
      }
      if (workflow.step !== 'COMPLETE') throw new TenantError('CONFLICT');
      if (target.provisioning_state !== 'PROVISIONING' || target.local_state === 'ARCHIVED' || target.local_state === 'PURGING' || target.local_state === 'PURGED') {
        throw new TenantError('CONFLICT');
      }
      const unreadyParent = await query<{ id: string }>(`SELECT p.id FROM foundation.tenant_closure c
        JOIN foundation.tenant p ON p.id=c.ancestor_id WHERE c.descendant_id=$1 AND c.depth>0
        AND (p.local_state<>'ACTIVE' OR p.provisioning_state<>'READY') LIMIT 1`, [tenantId]);
      if (unreadyParent.rowCount) throw new TenantError('CONFLICT');

      const registry = new PgRegistryRepository(query);
      await registry.lock('MODULE');
      await registry.lock('DATASOURCE');
      const sourceId = stableId('source', workflowId, planVersion);
      const source = await registry.list('DATASOURCE');
      const existingSource = source.find(node => node.category === 'DATASOURCE' && node.id === sourceId);
      if (existingSource) throw new TenantError('CONFLICT');
      const datasourceVersion = await registry.getTreeVersion('DATASOURCE');
      await registry.insert({ category: 'DATASOURCE', id: sourceId, parentId: null, nodeType: 'SOURCE',
        name: `Provisioned ${sourceId}`, orderKey: sourceId, state: 'ACTIVE', version: 1, adapterType: 'postgres',
        secretConfigured: false, description: null }, datasourceVersion);
      const secretBindings = new PgSecretBindingRepository(query);
      await secretBindings.set({ kind: 'DATASOURCE_SOURCE', id: sourceId, slot: 'runtime' }, resource!.runtimeSecretRef! as OpaqueSecretRef, 1);

      const routes: ResolvedRoute[] = [];
      for (const route of plan.routes) {
        const binding = await this.ensureBinding(query, route, tenantId, sourceId, planVersion, workflowId);
        const selected = await selectRouteSource(query, binding);
        if (selected.source.id !== sourceId || selected.matchedRule !== 'EXACT') throw new TenantError('CONFLICT');
        const saved = (await query<RouteRow>('SELECT id,source_id,version FROM foundation.data_route WHERE binding_id=$1 FOR UPDATE', [binding.id])).rows[0];
        if (saved && saved.source_id !== sourceId) throw new TenantError('CONFLICT');
        const routeId = saved?.id ?? stableId('route', workflowId, planVersion, route.moduleId, route.alias);
        const routeVersion = (saved?.version ?? 0) + 1;
        if (routeVersion > 2_147_483_647) throw new TenantError('VERSION_CONFLICT');
        await query(`INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
          VALUES($1,$2,$3,$4,'EXACT',$5) ON CONFLICT(binding_id) DO UPDATE SET
          binding_version=EXCLUDED.binding_version,source_id=EXCLUDED.source_id,matched_rule=EXCLUDED.matched_rule,version=EXCLUDED.version`,
        [routeId,binding.id,binding.version,sourceId,routeVersion]);
        routes.push({ routeId, tenantId, sourceId, version: routeVersion, matchedRule: 'EXACT' });
      }

      const nextTenantVersion = target.version + 1;
      if (!Number.isSafeInteger(nextTenantVersion) || nextTenantVersion > 2_147_483_647) throw new TenantError('VERSION_CONFLICT');
      const changedTenant = await query(`UPDATE foundation.tenant SET local_state='ACTIVE',provisioning_state='READY',version=$1
        WHERE id=$2 AND version=$3 AND provisioning_state='PROVISIONING'`, [nextTenantVersion,tenantId,target.version]);
      if (changedTenant.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      const changedWorkflow = await query(`UPDATE foundation.workflow SET state='COMPLETE',step='COMPLETE',owner=NULL,lease_until=NULL
        WHERE id=$1 AND authorized_subject_id=$2 AND state='RUNNING' AND owner=$3 AND attempt=$4 AND lease_until>clock_timestamp()`,
      [workflowId,actor.subjectId,lease.owner,lease.attempt]);
      if (changedWorkflow.rowCount !== 1) throw new TenantError('LEASE_LOST');

      const rawOccurredAt = (await query<{ occurred_at: Date | string }>('SELECT transaction_timestamp() AS occurred_at')).rows[0]!.occurred_at;
      const occurredAt = rawOccurredAt instanceof Date ? rawOccurredAt.toISOString() : rawOccurredAt;
      const auditId = randomUUID();
      const outboxId = randomUUID();
      await query('INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [auditId,tenantId,nextTenantVersion,actor.subjectId,'tenant.provision.complete',workflowId,occurredAt]);
      await insertValidatedOutbox(query,{ eventId:outboxId,aggregateId:tenantId,aggregateVersion:nextTenantVersion,
        type:'tenant.provision.completed',payload:{ tenantId,planVersion,routes:routes.map(item => ({ routeId:item.routeId,sourceId:item.sourceId,version:item.version })) },occurredAt });
      return Object.freeze({ status: 'COMPLETE', tenantId, planVersion, routes: Object.freeze(routes) });
    });
  }

  private async ensureBinding(query: TransactionQuery, route: ProvisioningRouteTarget, tenantId: string, sourceId: string,
    planVersion: number, workflowId: string) {
    const bindings = new PgDatasourceBindingRepository(query);
    const current = await bindings.getExact(tenantId, route.moduleId, route.alias);
    if (!current) {
      if (route.expectedBindingVersion !== null) throw new TenantError('VERSION_CONFLICT');
      const module = await query<{ state: string }>("SELECT state FROM foundation.registry_node WHERE category='MODULE' AND id=$1", [route.moduleId]);
      if (module.rows[0]?.state !== 'ACTIVE') throw new TenantError('CONFLICT');
      const binding = { id: stableId('binding', workflowId, planVersion, route.moduleId, route.alias), tenantId,
        moduleId: route.moduleId, alias: route.alias, sourceId, fallbackOrder: 'TENANT_FIRST' as const,
        isDefault: false, buildState: null, state: 'ACTIVE' as const, version: 1 };
      await bindings.insert(binding);
      return binding;
    }
    if (route.expectedBindingVersion === null || current.version !== route.expectedBindingVersion) throw new TenantError('VERSION_CONFLICT');
    if (current.state !== 'ACTIVE' || current.sourceId !== null && current.sourceId !== sourceId) throw new TenantError('CONFLICT');
    if (current.sourceId === sourceId) return current;
    const updated = { ...current, sourceId, version: current.version + 1 };
    await bindings.updateVersioned(updated,current.version);
    return updated;
  }

  private async readPublishedRoutes(query: TransactionQuery, tenantId: string, routes: readonly ProvisioningRouteTarget[], expectedSourceId: string): Promise<ResolvedRoute[]> {
    const output: ResolvedRoute[] = [];
    for (const target of routes) {
      const row = (await query<{ route_id:string; tenant_id:string; source_id:string; version:number; matched_rule:ResolvedRoute['matchedRule'] }>(
        `SELECT r.id AS route_id,b.tenant_id,r.source_id,r.version,r.matched_rule FROM foundation.data_route r
          JOIN foundation.datasource_binding b ON b.id=r.binding_id AND b.version=r.binding_version AND b.state='ACTIVE'
          JOIN foundation.registry_node s ON s.category='DATASOURCE' AND s.id=r.source_id AND s.state='ACTIVE'
         WHERE b.tenant_id=$1 AND b.module_id=$2 AND b.alias=$3`, [tenantId,target.moduleId,target.alias])).rows[0];
      if (!row) throw new TenantError('CONFLICT');
      if (row.source_id !== expectedSourceId || row.matched_rule !== 'EXACT') throw new TenantError('CONFLICT');
      output.push({ routeId: row.route_id,tenantId: row.tenant_id,sourceId: row.source_id,version: row.version,matchedRule: row.matched_rule });
    }
    return output;
  }
}

function eligibleResource(resource: ProvisioningResource | null, tenantId: string, plan: ProvisioningPlan): resource is ProvisioningResource {
  if (!resource || resource.tenantId !== tenantId || resource.planVersion !== plan.version || resource.providerId !== plan.providerId
    || resource.targetRef !== plan.targetRef || resource.targetKind !== plan.targetKind || resource.step !== 'VERIFY'
    || resource.status !== 'VERIFIED' || resource.outcome !== 'CONFIRMED' || !hasRequiredVerificationProof(resource.proof)
    || !resource.resourceRef || !resource.runtimeSecretRef) return false;
  if (plan.targetKind === 'CREATE_NEW' && resource.ownership !== 'CREATED_BY_JOB') return false;
  if (plan.targetKind === 'ADOPT_EXISTING' && resource.ownership !== 'ADOPTED_EXTERNAL') return false;
  return true;
}
function hasRequiredVerificationProof(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proof = value as Record<string, unknown>;
  return proof.schemaVersion === 1 && typeof proof.runtimeRole === 'string'
    && proof.runtimeRole.length > 0 && proof.runtimeRole.length <= 128;
}
function stableId(prefix: string, ...parts: (string | number)[]): string {
  const digest = createHash('sha256').update(parts.join('\0')).digest('hex').slice(0,32);
  return `${prefix}-${digest}`;
}
function safeId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
}
