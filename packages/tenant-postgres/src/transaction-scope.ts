import type { ConfigNodeTransactionScope, DatasourceBindingTransactionScope, IdentityRevalidator, ProvisioningPlanTransactionScope, ProvisioningRequestTransactionScope, ProvisioningResourceTransactionScope, RegistryTransactionScope, SecretIntentTransactionScope, TenantCreateProvisioningScope, TenantLifecycleTransactionScope, ThirdMappingTransactionScope, TransactionScope } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';
import { insertValidatedOutbox } from './outbox-event-writer.js';
import type { ProvisioningPlan, ProvisioningWorkflowContext } from '@ts-foundation/tenant-core';
import { TenantError } from '@ts-foundation/tenant-core';
import type { ProvisioningWorkflowState } from '@ts-foundation/tenant-core';
import { PgTenantRepository } from './tenant-repository.js';
import { PgIdentityRepository } from './identity-repository.js';
import { PgManagementPolicy } from './management-policy.js';
import { PgBusinessGrantRepository } from './business-grant-repository.js';
import { PgConfigNodeRepository } from './config-node-repository.js';
import { PgThirdMappingRepository } from './third-mapping-repository.js';
import { PgRegistryRepository } from './registry-repository.js';
import { PgSecretIntentRepository } from './secret-intent-repository.js';
import { PgSecretBindingRepository } from './secret-binding-repository.js';
import { PgDatasourceBindingRepository } from './datasource-binding-repository.js';
import { PgProvisioningRequestRepository } from './provisioning-request-repository.js';
import { PgProvisioningPlanRepository } from './provisioning-plan-repository.js';
import { PgProvisioningResourceRepository } from './provisioning-resource-repository.js';
import { PgTenantLifecycleRepository } from './tenant-lifecycle-repository.js';
import { PgRequestIdempotencyRepository } from './request-idempotency-repository.js';
import { PgTenantMoveImpactRepository } from './tenant-move-impact-repository.js';

export function createTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): TransactionScope {
  const identities = new PgIdentityRepository(query, revalidate);
  return {
    tenants: new PgTenantRepository(query),
    tenantMoveImpacts: new PgTenantMoveImpactRepository(query),
    identities,
    membershipQueries: identities,
    administratorQueries: identities,
    businessGrants: new PgBusinessGrantRepository(query),
    management: new PgManagementPolicy(query, revalidate),
    idempotency: new PgRequestIdempotencyRepository(query),
    appendAudit: createAuditAppender(query),
    appendOutbox: createOutboxAppender(query),
  };
}

export function createConfigNodeTransactionScope(query: TransactionQuery): ConfigNodeTransactionScope {
  const configNodes = new PgConfigNodeRepository(query);
  return { configNodes, configNodeQueries: configNodes, secretBindings: new PgSecretBindingRepository(query),
    idempotency: new PgRequestIdempotencyRepository(query), appendAudit: createAuditAppender(query), appendOutbox: createOutboxAppender(query) };
}

export function createThirdMappingTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): ThirdMappingTransactionScope {
  return {
    thirdMappings: new PgThirdMappingRepository(query), tenants: new PgTenantRepository(query),
    management: new PgManagementPolicy(query, revalidate), secretBindings: new PgSecretBindingRepository(query),
    idempotency: new PgRequestIdempotencyRepository(query),
    appendAudit: createAuditAppender(query), appendOutbox: createOutboxAppender(query),
  };
}

export function createRegistryTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): RegistryTransactionScope {
  return { registry: new PgRegistryRepository(query), management: new PgManagementPolicy(query, revalidate),
    secretBindings: new PgSecretBindingRepository(query), idempotency: new PgRequestIdempotencyRepository(query),
    appendAudit: createAuditAppender(query), appendOutbox: createOutboxAppender(query) };
}

export function createSecretIntentTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): SecretIntentTransactionScope {
  return { intents: new PgSecretIntentRepository(query), bindings: new PgSecretBindingRepository(query), identities: new PgIdentityRepository(query, revalidate), management: new PgManagementPolicy(query, revalidate), appendAudit: createAuditAppender(query), appendOutbox: createOutboxAppender(query) };
}

export function createDatasourceBindingTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): DatasourceBindingTransactionScope {
  return {
    bindings: new PgDatasourceBindingRepository(query), registry: new PgRegistryRepository(query),
    management: new PgManagementPolicy(query, revalidate), idempotency: new PgRequestIdempotencyRepository(query),
    appendAudit: createAuditAppender(query), appendOutbox: createOutboxAppender(query),
  };
}

export function createProvisioningRequestTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): ProvisioningRequestTransactionScope {
  return {
    management: new PgManagementPolicy(query, revalidate),
    workflowRequests: new PgProvisioningRequestRepository(query),
  };
}

export function createProvisioningPlanTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): ProvisioningPlanTransactionScope {
  return {
    management: new PgManagementPolicy(query, revalidate),
    plans: new PgProvisioningPlanRepository(query),
    appendAudit: createAuditAppender(query), appendOutbox: createOutboxAppender(query),
  };
}

export function createTenantCreateProvisioningTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): TenantCreateProvisioningScope {
  const base = createTransactionScope(query, revalidate);
  return { ...base, idempotency: new PgRequestIdempotencyRepository(query),
    plans: new PgProvisioningPlanRepository(query), workflowRequests: new PgProvisioningRequestRepository(query) };
}

export function createProvisioningResourceTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): ProvisioningResourceTransactionScope {
  return {
    management: new PgManagementPolicy(query, revalidate),
    workflows: { async get(workflowId) {
      const result = await query<{ id: string; tenant_id: string; plan_version: string | number | null; type: ProvisioningWorkflowContext['type']; initiator_subject_id: string | null; authorized_subject_id: string | null; state: string; owner: string | null; attempt: number; lease_until: Date | string | null }>(
        'SELECT id,tenant_id,plan_version,type,initiator_subject_id,authorized_subject_id,state,owner,attempt,lease_until FROM foundation.workflow WHERE id=$1', [workflowId]);
      const row = result.rows[0];
      return row ? { id: row.id, tenantId: row.tenant_id, planVersion: row.plan_version === null ? null : Number(row.plan_version),
        type: row.type,
        initiatorSubjectId: row.initiator_subject_id ?? '', authorizedSubjectId: row.authorized_subject_id, state: provisioningWorkflowState(row.state),
        owner: row.owner, attempt: row.attempt,
        leaseUntil: row.lease_until === null ? null : row.lease_until instanceof Date ? row.lease_until.toISOString() : new Date(row.lease_until).toISOString() } : null;
    } },
    plans: { async get(tenantId, version) {
      const result = await query<{ tenant_id: string; version: string | number; target_kind: ProvisioningPlan['targetKind']; provider_id: string; target_ref: string; migration_policy_id: string; routes: ProvisioningPlan['routes']; created_at: Date | string }>(
        'SELECT tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_at FROM foundation.provisioning_plan WHERE tenant_id=$1 AND version=$2', [tenantId, version]);
      const row = result.rows[0];
      if (!row || !Array.isArray(row.routes)) return null;
      return Object.freeze({ tenantId: row.tenant_id, version: Number(row.version), targetKind: row.target_kind,
        providerId: row.provider_id, targetRef: row.target_ref, migrationPolicyId: row.migration_policy_id,
        routes: Object.freeze(row.routes.map(route => Object.freeze(route))),
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString() });
    } },
    resources: new PgProvisioningResourceRepository(query),
    appendAudit: createAuditAppender(query), appendOutbox: createOutboxAppender(query),
  };
}

function provisioningWorkflowState(value: string): ProvisioningWorkflowState {
  if (value === 'PENDING' || value === 'RUNNING' || value === 'BLOCKED_AUTH' || value === 'COMPLETE') return value;
  throw new TenantError('CONFLICT');
}

export function createTenantLifecycleTransactionScope(query: TransactionQuery, revalidate?: IdentityRevalidator): TenantLifecycleTransactionScope {
  return {
    tenants: new PgTenantRepository(query), lifecycle: new PgTenantLifecycleRepository(query),
    management: new PgManagementPolicy(query,revalidate), appendAudit: createAuditAppender(query), appendOutbox: createOutboxAppender(query),
  };
}

function createAuditAppender(query: TransactionQuery): ConfigNodeTransactionScope['appendAudit'] {
  return async event => { await query('INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [event.eventId,event.aggregateId,event.aggregateVersion,event.actorId,event.action,event.requestId,event.occurredAt]); };
}
function createOutboxAppender(query: TransactionQuery): ConfigNodeTransactionScope['appendOutbox'] {
  return async event => insertValidatedOutbox(query,event);
}
