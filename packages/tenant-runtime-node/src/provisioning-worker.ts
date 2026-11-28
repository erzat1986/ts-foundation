import { TenantError } from '@ts-foundation/tenant-core';
import type { ProvisioningWorkflowRunResult, TenantContext } from '@ts-foundation/tenant-core';
import { assertTrustedContext, type TrustedTenantContext } from './context.js';
import { isIdentifier } from './identifier.js';

export interface TenantProvisioningWorkerService {
  runNext(actor: TenantContext, workflowId: string, workerId: string): Promise<ProvisioningWorkflowRunResult>;
}

export interface TenantProvisioningWorkerOptions {
  /** Every invocation resolves a fresh host identity; credentials and contexts are never cached here. */
  readonly getFreshActor: () => Promise<TrustedTenantContext>;
  readonly service: TenantProvisioningWorkerService;
  readonly workerId: string;
}

/** One invocation runs one durable provisioning step with a newly authenticated subject. */
export class TenantProvisioningWorker {
  constructor(private readonly options: TenantProvisioningWorkerOptions) {
    if (!options || !isIdentifier(options.workerId) || !options.service || typeof options.service.runNext !== 'function'
      || typeof options.getFreshActor !== 'function') throw new TenantError('INVALID_INPUT');
  }

  async runOne(workflowId: string): Promise<ProvisioningWorkflowRunResult> {
    if (!isIdentifier(workflowId)) throw new TenantError('INVALID_INPUT');
    const actor = await this.options.getFreshActor();
    assertTrustedContext(actor);
    return this.options.service.runNext(actor,workflowId,this.options.workerId);
  }
}

\n