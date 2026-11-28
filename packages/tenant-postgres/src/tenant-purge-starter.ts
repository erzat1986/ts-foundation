import { TenantError } from '@ts-foundation/tenant-core';
import type { Clock, TenantContext, TenantLifecycleTransactionScope, TenantPurgeStarter } from '@ts-foundation/tenant-core';
import type { PgSecurityChangeCoordinator } from './security-change-coordinator.js';
import type { PgUnitOfWork } from './uow.js';

/** 将归档租户置于排他安全屏障内；intent和workflow绑定于同一prepare事务。 */
export class PgTenantPurgeStarter implements TenantPurgeStarter {
  constructor(private readonly uow: PgUnitOfWork, private readonly security: PgSecurityChangeCoordinator,
    private readonly clock: Clock) {}

  async start(actor: TenantContext, workflowId: string, tenantId: string, expectedTenantVersion: number): Promise<'STARTED' | 'PENDING'> {
    const workflow = await this.uow.tenantLifecycleTransaction(async tx => {
      const current = await tx.lifecycle.getWorkflow(workflowId);
      if (!current || current.tenantId !== tenantId || current.expectedTenantVersion !== expectedTenantVersion) throw new TenantError('NOT_FOUND');
      if (current.authorizedSubjectId !== actor.subjectId || current.initiatorSubjectId !== actor.subjectId) throw new TenantError('FORBIDDEN');
      await tx.management.checkManagement(actor, tenantId, 'tenant:purge');
      return current;
    });
    if (workflow.state === 'COMPLETE') return 'STARTED';
    if (workflow.state === 'RUNNING' && workflow.step !== 'CHECK_CHILDREN') return 'STARTED';
    if (workflow.state !== 'PENDING' || workflow.step !== 'CHECK_CHILDREN') throw new TenantError('CONFLICT');

    const authorize = async (tx: TenantLifecycleTransactionScope): Promise<void> => {
      await tx.tenants.lockTree();
      const current = await tx.lifecycle.getWorkflow(workflowId);
      const tenant = await tx.tenants.get(tenantId);
      if (!current || current.tenantId !== tenantId || current.expectedTenantVersion !== expectedTenantVersion
        || current.authorizedSubjectId !== actor.subjectId || current.state !== 'PENDING' || current.step !== 'CHECK_CHILDREN'
        || !tenant || tenant.localState !== 'ARCHIVED' || tenant.version !== expectedTenantVersion) throw new TenantError('VERSION_CONFLICT');
      await tx.management.checkManagement(actor, tenantId, 'tenant:purge');
      if ((await tx.tenants.listTreePage(tenantId, 'children', false, null, 1)).length > 0) throw new TenantError('CONFLICT');
      const record = await tx.lifecycle.getRecord(tenantId);
      const now = Date.parse(this.clock.now());
      if (!record || record.version !== expectedTenantVersion || !record.purgeEligibleAt
        || !Number.isFinite(now) || Date.parse(record.purgeEligibleAt) > now) throw new TenantError('CONFLICT');
    };
    const mutate = async (tx: TenantLifecycleTransactionScope, intentId: string): Promise<void> => {
      await tx.lifecycle.startPurge(workflowId, tenantId, expectedTenantVersion, intentId, this.clock.now());
    };
    const result = workflow.securityIntentId
      ? await this.security.resumeTenantPurge(actor, workflow.securityIntentId, authorize, mutate)
      : await this.security.runTenantPurge(actor, tenantId, expectedTenantVersion, authorize, mutate,
        (tx, intentId) => tx.lifecycle.bindSecurityIntent(workflowId, intentId));
    return result.status === 'PENDING' ? 'PENDING' : 'STARTED';
  }
}
