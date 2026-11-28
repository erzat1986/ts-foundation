import { ProvisioningPlanService } from '@ts-foundation/tenant-core';
import type { Clock, IdentityRevalidator, ProvisioningPlan, PutProvisioningPlanCommand, TenantContext } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { PgProvisioningPlanUnitOfWork } from './provisioning-plan-unit-of-work.js';

/** 固定授权的PostgreSQL facade；不向包消费者暴露SQL repository或事务注入点。 */
export class PgProvisioningPlanService {
  private readonly service: ProvisioningPlanService;

  constructor(pool: Pool, options: { readonly nextId: () => string; readonly clock: Clock; readonly identityRevalidator?: IdentityRevalidator }) {
    this.service = new ProvisioningPlanService({
      uow: new PgProvisioningPlanUnitOfWork(pool, options.identityRevalidator),
      nextId: options.nextId,
      clock: options.clock,
    });
  }

  put(actor: TenantContext, command: PutProvisioningPlanCommand): Promise<ProvisioningPlan> {
    return this.service.put(actor, command);
  }
}
