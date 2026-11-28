import type { FastifyInstance } from 'fastify';
import { tenantFastifyPlugin } from '@ts-foundation/tenant-fastify';
import type { TenantFastifyOptions } from '@ts-foundation/tenant-fastify';

/** 把租户API挂入宿主已有Fastify实例；身份验证和业务facade仍由宿主提供。 */
export function registerTenantApi(app: FastifyInstance, options: TenantFastifyOptions): FastifyInstance {
  app.register(tenantFastifyPlugin, options);
  return app;
}
