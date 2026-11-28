import type { TenantApiInvocation, TenantApiInvocationFor, TenantApiOperationHandler } from '@ts-foundation/tenant-contracts';
import type { TenantContext } from '@ts-foundation/tenant-core';
import type { TrustedTenantContext } from '@ts-foundation/tenant-runtime-node';
import type { TenantFastifyHandlers } from '@ts-foundation/tenant-fastify';
import type { TenantApiHandlers, TenantNestRuntimeOptions } from '../../packages/tenant-nestjs/src/types.js';

type TenantReadId = 'get_api_v1_tenants_tenantId_';
declare const runtime: TenantNestRuntimeOptions;
declare const fastifyHandlers: TenantFastifyHandlers;
declare const untrustedInvocation: TenantApiInvocation<TenantContext>;
declare const untrustedTenantRead: TenantApiInvocationFor<TenantReadId, TenantContext>;
declare const trustedTenantRead: TenantApiInvocationFor<TenantReadId, TrustedTenantContext>;

// @ts-expect-error Nest's public executor must not accept an unbranded actor.
void runtime.execute(untrustedInvocation);
// @ts-expect-error Individual Nest handlers must retain the trusted-context brand.
void runtime.handlers.get_api_v1_tenants_tenantId_(untrustedTenantRead);
void runtime.handlers.get_api_v1_tenants_tenantId_(trustedTenantRead);
// @ts-expect-error Fastify's public handlers must preserve the same trusted boundary.
void fastifyHandlers.get_api_v1_tenants_tenantId_(untrustedTenantRead);
void fastifyHandlers.get_api_v1_tenants_tenantId_(trustedTenantRead);

const hostFacade: TenantApiOperationHandler<TenantReadId, TenantContext> = async invocation => ({
  status: invocation.actor.subjectId ? 200 : 401,
  body: {},
});
const compatibleApplicationHandler: TenantApiHandlers[TenantReadId] = hostFacade;
void compatibleApplicationHandler;
