import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
export interface WorkflowLease { readonly id: string; readonly owner: string; readonly attempt: number; }
export class PgWorkflowStore {
  constructor(private readonly pool: Pool) {}
  async create(job: { id: string; tenantId: string; type: string }): Promise<void> {
    await this.pool.query('INSERT INTO foundation.workflow(id,tenant_id,type) VALUES($1,$2,$3)', [job.id,job.tenantId,job.type]);
  }
  async claim(id: string, owner: string, leaseMs: number): Promise<WorkflowLease | null> {
    if (!owner || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) throw new TenantError('INVALID_LEASE');
    const result = await this.pool.query<WorkflowLease>("UPDATE foundation.workflow SET owner=$2,attempt=attempt+1,lease_until=clock_timestamp()+$3*interval '1 millisecond',state='RUNNING' WHERE id=$1 AND state IN ('PENDING','RUNNING') AND (lease_until IS NULL OR lease_until<=clock_timestamp()) RETURNING id,owner,attempt", [id,owner,leaseMs]);
    return result.rows[0] ?? null;
  }
  async checkpoint(lease: WorkflowLease, step: string): Promise<void> {
    const result = await this.pool.query('UPDATE foundation.workflow SET step=$4 WHERE id=$1 AND owner=$2 AND attempt=$3 AND lease_until>clock_timestamp()', [lease.id,lease.owner,lease.attempt,step]);
    if (result.rowCount !== 1) throw new TenantError('LEASE_LOST');
  }
}
