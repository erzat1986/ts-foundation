import { TenantError } from '@ts-foundation/tenant-core';
import type { ProvisioningResource, ProvisioningResourceRepository } from '@ts-foundation/tenant-core';
import type { ProvisioningExecutionLease } from '@ts-foundation/tenant-core';
import { normalizeProvisioningProof } from '@ts-foundation/tenant-core';
import type { QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';

interface ResourceRow extends QueryResultRow {
  workflow_id: string;
  tenant_id: string;
  plan_version: string | number;
  provider_id: string;
  target_ref: string;
  target_kind: ProvisioningResource['targetKind'];
  step: ProvisioningResource['step'];
  attempt: number;
  sequence: string | number;
  operation_key: string;
  status: ProvisioningResource['status'];
  outcome: ProvisioningResource['outcome'];
  resource_ref: string | null;
  ownership: ProvisioningResource['ownership'];
  receipt_ref: string | null;
  runtime_secret_ref: string | null;
  proof: unknown;
  version: string | number;
  created_at: Date | string;
  updated_at: Date | string;
}

const SELECT_RESOURCE = `SELECT r.workflow_id,r.tenant_id,r.plan_version,r.provider_id,r.target_ref,r.target_kind,
  r.step,r.attempt,r.sequence,r.operation_key,r.status,r.outcome,r.resource_ref,r.ownership,r.receipt_ref,
  r.runtime_secret_ref,r.proof,r.version,r.created_at,r.updated_at
  FROM foundation.provisioning_resource r`;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** Explicit ledger writes only; it deliberately has no generic SQL or delete operation. */
export class PgProvisioningResourceRepository implements ProvisioningResourceRepository {
  constructor(private readonly query: TransactionQuery) {}

  async getLatest(workflowId: string): Promise<ProvisioningResource | null> {
    requireIdentifier(workflowId);
    const result = await this.query<ResourceRow>(`${SELECT_RESOURCE}
      WHERE r.workflow_id=$1 ORDER BY r.sequence DESC LIMIT 1`, [workflowId]);
    return result.rows[0] ? mapResource(result.rows[0]) : null;
  }

  async assertExecutionLease(actorSubjectId: string, lease: ProvisioningExecutionLease): Promise<void> {
    if (!lease || !lease.id) throw new TenantError('INVALID_LEASE');
    await this.lockWritableWorkflow(lease.id, actorSubjectId, lease);
  }

  async create(record: ProvisioningResource, actorSubjectId: string, lease: ProvisioningExecutionLease): Promise<void> {
    const proof = validateNewResource(record);
    await this.lockWritableWorkflow(record.workflowId, actorSubjectId, lease);
    try {
      const inserted = await this.query(`INSERT INTO foundation.provisioning_resource(
        workflow_id,operation_key,tenant_id,plan_version,provider_id,target_ref,target_kind,step,attempt,sequence,
        resource_ref,ownership,status,outcome,receipt_ref,runtime_secret_ref,proof,version,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20)`, [
        record.workflowId, record.operationKey, record.tenantId, record.planVersion, record.providerId,
        record.targetRef, record.targetKind, record.step, record.attempt, record.sequence, record.resourceRef, record.ownership,
        record.status, record.outcome, record.receiptRef, record.runtimeSecretRef, JSON.stringify(proof),
        record.version, record.createdAt, record.updatedAt,
      ]);
      if (inserted.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    } catch (error) {
      const code = postgresCode(error);
      if (code === '23505') throw new TenantError('CONFLICT');
      if (code === '23503' || code === '23514') throw new TenantError('INVALID_INPUT');
      throw error;
    }
  }

  async compareAndSet(record: ProvisioningResource, expectedVersion: number, actorSubjectId: string, lease: ProvisioningExecutionLease): Promise<void> {
    const proof = validateResource(record);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || record.version !== expectedVersion + 1) {
      throw new TenantError('VERSION_CONFLICT');
    }
    await this.lockWritableWorkflow(record.workflowId, actorSubjectId, lease);
    const locked = await this.query<ResourceRow>(`${SELECT_RESOURCE}
      WHERE r.workflow_id=$1 AND r.operation_key=$2 FOR UPDATE OF r`, [record.workflowId, record.operationKey]);
    const row = locked.rows[0];
    if (!row) throw new TenantError('VERSION_CONFLICT');
    const current = mapResource(row);
    if (!sameIdentity(current, record)) throw new TenantError('CONFLICT');
    if (current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
    if (!allowedTransition(current, record)) throw new TenantError('CONFLICT');

    try {
      const changed = await this.query(`UPDATE foundation.provisioning_resource SET
        status=$1,outcome=$2,resource_ref=$3,ownership=$4,receipt_ref=$5,runtime_secret_ref=$6,
        proof=$7::jsonb,version=$8,updated_at=$9
        WHERE workflow_id=$10 AND operation_key=$11 AND version=$12`, [
        record.status, record.outcome, record.resourceRef, record.ownership, record.receiptRef,
        record.runtimeSecretRef, JSON.stringify(proof), record.version, record.updatedAt,
        record.workflowId, record.operationKey, expectedVersion,
      ]);
      if (changed.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    } catch (error) {
      if (error instanceof TenantError) throw error;
      const code = postgresCode(error);
      if (code === '23505') throw new TenantError('CONFLICT');
      if (code === '23514') throw new TenantError('CONFLICT');
      throw error;
    }
  }

  private async lockWritableWorkflow(workflowId: string, actorSubjectId: string, lease: ProvisioningExecutionLease): Promise<void> {
    if (!actorSubjectId || actorSubjectId.length > 200 || !lease || lease.id !== workflowId
      || !isIdentifier(lease.owner) || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1) throw new TenantError('INVALID_LEASE');
    const result = await this.query<{ state: string; authorized_subject_id: string | null; owner: string | null; attempt: number; lease_valid: boolean }>(
      `SELECT state,authorized_subject_id,owner,attempt,lease_until>clock_timestamp() AS lease_valid
       FROM foundation.workflow WHERE id=$1 FOR UPDATE`, [workflowId]);
    const workflow = result.rows[0];
    if (!workflow) throw new TenantError('NOT_FOUND');
    if (workflow.authorized_subject_id !== actorSubjectId) throw new TenantError('FORBIDDEN');
    if (workflow.state !== 'RUNNING') throw new TenantError('CONFLICT');
    if (workflow.owner !== lease.owner || workflow.attempt !== lease.attempt || workflow.lease_valid !== true) throw new TenantError('LEASE_LOST');
  }
}

type SafeProvisioningProof = Readonly<Record<string,string|number|boolean|null>>;

function validateNewResource(value: ProvisioningResource): SafeProvisioningProof {
  const proof = validateResource(value);
  if (value.version !== 1 || value.outcome !== null || !initialStatus(value)) throw new TenantError('INVALID_INPUT');
  return proof;
}

function validateResource(value: ProvisioningResource): SafeProvisioningProof {
  if (!value || !isIdentifier(value.workflowId) || !isIdentifier(value.tenantId)
    || !isIdentifier(value.operationKey) || !isIdentifier(value.providerId)
    || !isIdentifier(value.targetRef) || !Number.isSafeInteger(value.planVersion) || value.planVersion < 1
    || !Number.isSafeInteger(value.attempt) || value.attempt < 1 || value.attempt > 1000
    || !Number.isSafeInteger(value.sequence) || value.sequence < 1 || value.sequence > Number.MAX_SAFE_INTEGER
    || !Number.isSafeInteger(value.version) || value.version < 1 || !Number.isFinite(Date.parse(value.createdAt))
    || !Number.isFinite(Date.parse(value.updatedAt))) throw new TenantError('INVALID_INPUT');
  for (const ref of [value.resourceRef, value.receiptRef, value.runtimeSecretRef]) {
    if (ref !== null && !isIdentifier(ref)) throw new TenantError('INVALID_INPUT');
  }
  const proof = normalizeProvisioningProof(value.proof);
  if (!proof) throw new TenantError('INVALID_INPUT');
  if (value.step === 'CREATE' && value.targetKind !== 'CREATE_NEW'
    || value.step === 'ADOPT' && value.targetKind !== 'ADOPT_EXISTING') throw new TenantError('INVALID_INPUT');
  if (value.targetKind === 'ADOPT_EXISTING' && value.ownership === 'CREATED_BY_JOB') throw new TenantError('CONFLICT');
  return proof;
}

function initialStatus(value: ProvisioningResource): boolean {
  if (value.step === 'CREATE' || value.step === 'ADOPT') return value.status === 'PENDING';
  if (value.step === 'MIGRATE') return value.status === 'MIGRATING' && value.resourceRef !== null && value.ownership !== null;
  return value.step === 'VERIFY' && value.status === 'VERIFYING' && value.resourceRef !== null
    && value.ownership !== null && value.runtimeSecretRef !== null;
}

function sameIdentity(a: ProvisioningResource, b: ProvisioningResource): boolean {
  return a.workflowId === b.workflowId && a.tenantId === b.tenantId && a.planVersion === b.planVersion
    && a.providerId === b.providerId && a.targetRef === b.targetRef && a.targetKind === b.targetKind
    && a.step === b.step && a.attempt === b.attempt && a.sequence === b.sequence
    && a.operationKey === b.operationKey && a.createdAt === b.createdAt;
}

function allowedTransition(current: ProvisioningResource, next: ProvisioningResource): boolean {
  if (next.status === current.status && ['CREATE_UNKNOWN', 'UNKNOWN'].includes(current.status)) {
    return current.outcome === next.outcome && current.resourceRef === next.resourceRef
      && current.ownership === next.ownership && current.receiptRef === next.receiptRef
      && current.runtimeSecretRef === next.runtimeSecretRef
      && JSON.stringify(current.proof) === JSON.stringify(next.proof);
  }
  const transitions: Readonly<Record<ProvisioningResource['step'], readonly string[]>> = {
    CREATE: ['PENDING:RESOURCE_CONFIRMED', 'PENDING:CREATE_UNKNOWN', 'PENDING:FAILED', 'CREATE_UNKNOWN:RESOURCE_CONFIRMED', 'CREATE_UNKNOWN:FAILED', 'CREATE_UNKNOWN:CREATE_UNKNOWN'],
    ADOPT: ['PENDING:ADOPTED_EXTERNAL', 'PENDING:UNKNOWN', 'PENDING:FAILED', 'UNKNOWN:ADOPTED_EXTERNAL', 'UNKNOWN:FAILED', 'UNKNOWN:UNKNOWN'],
    MIGRATE: ['MIGRATING:MIGRATED', 'MIGRATING:UNKNOWN', 'MIGRATING:FAILED', 'UNKNOWN:MIGRATED', 'UNKNOWN:UNKNOWN', 'UNKNOWN:FAILED'],
    VERIFY: ['VERIFYING:VERIFIED', 'VERIFYING:UNKNOWN', 'VERIFYING:FAILED', 'UNKNOWN:VERIFIED', 'UNKNOWN:UNKNOWN', 'UNKNOWN:FAILED'],
  };
  return transitions[current.step].includes(`${current.status}:${next.status}`);
}

function mapResource(row: ResourceRow): ProvisioningResource {
  const proof = normalizeProvisioningProof(row.proof);
  const planVersion = Number(row.plan_version);
  const sequence = Number(row.sequence);
  const version = Number(row.version);
  if (!proof || !Number.isSafeInteger(planVersion) || !Number.isSafeInteger(sequence) || !Number.isSafeInteger(version)) {
    throw new TenantError('INVALID_TREE');
  }
  return Object.freeze({
    workflowId: row.workflow_id, tenantId: row.tenant_id, planVersion, providerId: row.provider_id,
    targetRef: row.target_ref, targetKind: row.target_kind, step: row.step, attempt: row.attempt, sequence,
    operationKey: row.operation_key, status: row.status, outcome: row.outcome, resourceRef: row.resource_ref,
    ownership: row.ownership, receiptRef: row.receipt_ref, runtimeSecretRef: row.runtime_secret_ref,
    proof, version, createdAt: timestamp(row.created_at), updatedAt: timestamp(row.updated_at),
  });
}

function requireIdentifier(value: unknown): asserts value is string {
  if (!isIdentifier(value)) throw new TenantError('INVALID_INPUT');
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

function timestamp(value: Date | string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TenantError('INVALID_TREE');
  return parsed.toISOString();
}

function postgresCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}
