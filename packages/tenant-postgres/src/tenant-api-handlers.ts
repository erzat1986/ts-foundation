import { createHash } from 'node:crypto';
import type { TenantApiHandlerMap } from '@ts-foundation/tenant-contracts';
import { canonicalizeGrantExpiry, TenantError } from '@ts-foundation/tenant-core';
import type { AccessGrant, AdministratorGrant, ConfigNode, ConfigValue, DatasourceBinding, JsonValue, OpaqueSecretRef, RegistryNode, ResolvedConfig, TenantContext, ThirdPartyTenantMapping } from '@ts-foundation/tenant-core';
import type { DatasourceSourceNode } from '@ts-foundation/tenant-core';
import type { PgTenantLifecycleService } from './tenant-lifecycle-service.js';
import type { PgTenantRegistryService } from './tenant-registry-service.js';
import type { PgTenantAuditQueryService } from './audit-query-service.js';
import type { PgThirdMappingService } from './third-mapping-service.js';
import type { PgMembershipService } from './membership-service.js';
import type { PgAccessGrantIssuanceService } from './business-grant-issuance-service.js';
import type { PgAccessGrantAdministrationService } from './business-grant-administration-service.js';
import type { PgRegistryService } from './registry-service.js';
import type { PgDatasourceBindingService } from './datasource-binding-service.js';
import type { PgAdministratorService } from './administrator-service.js';
import type { PgTenantJobQueryService } from './job-query-service.js';
import type { PgConfigNodeService } from './config-node-service.js';
import type { PgIsolationMigrationService } from './isolation-migration-service.js';
import type { PgTenantCreateProvisioningService } from './tenant-create-provisioning-service.js';

export type TenantCreateApiOperationId = 'post_api_v1_tenants';
export type TenantCreateApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantCreateApiOperationId>;

/** Creates the tenant, initial plan and workflow in one durable transaction. */
export function createTenantCreateApiHandlers(service: PgTenantCreateProvisioningService): TenantCreateApiHandlers {
  return {
    post_api_v1_tenants: async invocation => {
      const body = invocation.body as Record<string, unknown>;
      const key = invocation.headers['Idempotency-Key'];
      if (typeof key !== 'string') throw new TenantError('INVALID_INPUT');
      const tenant = await service.create(invocation.actor, {
        name: body.name as string, parentId: (body.parentId ?? null) as string | null,
        isolationMode: body.isolationMode as 'SHARED' | 'DEDICATED',
        ...(body.id === undefined ? {} : { id: body.id as string }),
        ...(body.description === undefined ? {} : { description: body.description as string }),
        ...(body.existingSourceId === undefined ? {} : { existingSourceId: body.existingSourceId as string }),
        idempotencyKey: key, requestId: invocation.requestId,
      });
      // 新建租户总是 INACTIVE/PENDING；该投影字段是公开 Tenant schema 的必填合同。
      return { status: 201, body: { ...tenant, effectiveActive: false } };
    },
  } satisfies TenantCreateApiHandlers;
}

export type TenantRegistryApiOperationId = 'get_api_v1_tenants' | 'get_api_v1_tenants_tenantId_' | 'get_api_v1_tenants_tenantId_tree'
  | 'patch_api_v1_tenants_tenantId_';
export type TenantRegistryApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantRegistryApiOperationId>;
export type TenantLifecycleApiOperationId = 'post_api_v1_tenants_tenantId_activate' | 'post_api_v1_tenants_tenantId_deactivate'
  | 'post_api_v1_tenants_tenantId_archive' | 'post_api_v1_tenants_tenantId_restore' | 'post_api_v1_tenants_tenantId_purge_previews'
  | 'post_api_v1_tenants_tenantId_purge_jobs';
export type TenantLifecycleApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantLifecycleApiOperationId>;
export type TenantAuditApiOperationId = 'get_api_v1_tenants_tenantId_audit';
export type TenantAuditApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantAuditApiOperationId>;
export type TenantJobApiOperationId = 'get_api_v1_jobs_jobId_';
export type TenantJobApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantJobApiOperationId>;
export type TenantIsolationMigrationApiOperationId = 'get_api_v1_tenants_tenantId_isolation_migrations'
  | 'post_api_v1_tenants_tenantId_isolation_migrations';
export type TenantIsolationMigrationApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantIsolationMigrationApiOperationId>;

/** Binds job reads to the tenant-authorized PostgreSQL status projection. */
export function createTenantJobApiHandlers(service: PgTenantJobQueryService): TenantJobApiHandlers {
  return {
    get_api_v1_jobs_jobId_: async invocation => ({
      status: 200,
      body: await service.get(invocation.actor, invocation.path.jobId),
    }),
  } satisfies TenantJobApiHandlers;
}

/** Starts a migration from a DB-derived route snapshot; 202 is the stable acceptance receipt, and GET returns later job state. */
export function createTenantIsolationMigrationApiHandlers(service: PgIsolationMigrationService): TenantIsolationMigrationApiHandlers {
  return {
    get_api_v1_tenants_tenantId_isolation_migrations: async invocation => {
      const page = await service.listForTenant(invocation.actor,requireConfigText(invocation.path.tenantId,128),
        invocation.query?.limit ?? 20,invocation.query?.cursor as string | undefined);
      return { status:200,body:{...page,requestId:invocation.requestId} };
    },
    post_api_v1_tenants_tenantId_isolation_migrations: async invocation => {
      const body = invocation.body as Record<string,unknown>;
      if (body.isolationMode !== 'SHARED' && body.isolationMode !== 'DEDICATED') throw new TenantError('INVALID_INPUT');
      const tenantId = requireConfigText(invocation.path.tenantId,128);
      const sourceId = body.sourceId === undefined ? undefined : requireConfigText(body.sourceId,128);
      const result = await service.startForTenant(invocation.actor,{
        tenantId,isolationMode:body.isolationMode,expectedVersion:requirePositiveVersion(body.expectedVersion),
        ...(sourceId ? { sourceId } : {}),
      },requireConfigText(invocation.headers['Idempotency-Key'],200),requireConfigText(invocation.requestId,200));
      return { status:202,body:{ id:result.id,state:'PENDING',version:1,requestId:result.requestId,
        attempt:0,step:'REQUESTED',type:'ISOLATION_MIGRATION',tenantId } };
    },
  } satisfies TenantIsolationMigrationApiHandlers;
}

export type TenantConfigApiOperationId = 'post_api_v1_tenants_tenantId_configs' | 'patch_api_v1_tenants_tenantId_configs_recordId_' | 'delete_api_v1_tenants_tenantId_configs_recordId_' | 'get_api_v1_tenants_tenantId_configs' | 'get_api_v1_tenants_tenantId_effective_configs';
export type TenantConfigApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantConfigApiOperationId>;

/** Binds the bounded tenant config page to the fixed PostgreSQL facade and safe DTO projection. */
export function createTenantConfigApiHandlers(service: PgConfigNodeService): TenantConfigApiHandlers {
  return {
    post_api_v1_tenants_tenantId_configs: async invocation => {
      const body = invocation.body as Record<string, unknown>;
      const tenantId = invocation.path.tenantId;
      if (body.type !== 'GROUP' && body.type !== 'VALUE') throw new TenantError('INVALID_INPUT');
      const name = requireConfigText(body.name,200);
      const parentId = body.parentId === undefined ? null : body.parentId;
      if (parentId !== null) requireConfigText(parentId,200);
      const orderKey = body.orderKey === undefined ? name : requireConfigText(body.orderKey,128);
      const expectedScopeVersion = body.expectedVersion === undefined
        ? await service.getTenantScopeVersion(invocation.actor,tenantId)
        : requirePositiveVersion(body.expectedVersion);
      const idempotency = configCreateIdempotency(tenantId,body,invocation.headers['Idempotency-Key']);
      const options = { requestId:invocation.requestId,idempotency };
      const scope = { type:'TENANT' as const,tenantId };
      if (body.type === 'GROUP') {
        if (['namespace','key','mode','value','secretRef'].some(key => Object.hasOwn(body,key))) throw new TenantError('INVALID_INPUT');
        const node = await service.createGroup(invocation.actor,
          { scope,parentId:parentId as string | null,name,orderKey,expectedScopeVersion },options);
        return { status:201,body:configNodeDto(node) };
      }
      const namespace = requireConfigText(body.namespace,200);
      const key = requireConfigText(body.key,200);
      if (body.mode !== 'SET' && body.mode !== 'CLEAR') throw new TenantError('INVALID_INPUT');
      if (Object.hasOwn(body,'secretRef')) {
        if (body.mode !== 'SET' || Object.hasOwn(body,'value')) throw new TenantError('INVALID_INPUT');
        const node = await service.createValueWithSecretRef(invocation.actor,
          { scope,parentId:parentId as string | null,name,orderKey,expectedScopeVersion,namespace,key },
          body.secretRef as never,options);
        return { status:201,body:configNodeDto(node) };
      }
      const setting: ConfigValue = body.mode === 'CLEAR' ? { mode:'CLEAR' } : { mode:'SET',value:body.value as JsonValue };
      const node = await service.createValue(invocation.actor,
        { scope,parentId:parentId as string | null,name,orderKey,expectedScopeVersion,namespace,key,setting },options);
      return { status:201,body:configNodeDto(node) };
    },
    patch_api_v1_tenants_tenantId_configs_recordId_: async invocation => {
      const body = invocation.body as Record<string, unknown>;
      const { node: current, scopeVersion } = await service.getTenantConfigNodeForManagement(invocation.actor, invocation.path.tenantId, invocation.path.recordId);
      if (body.type !== undefined && body.type !== current.type) throw new TenantError('INVALID_INPUT');
      const expectedNodeVersion = requirePositiveVersion(body.expectedVersion);
      const change: Record<string, unknown> = {};
      for (const field of ['parentId','name','orderKey'] as const) if (Object.hasOwn(body,field)) change[field] = body[field];
      if (current.type === 'GROUP') {
        if (['namespace','key','mode','value','secretRef'].some(field => Object.hasOwn(body,field))) throw new TenantError('INVALID_INPUT');
      } else {
        if (body.namespace !== undefined) change.namespace = requireConfigText(body.namespace,200);
        if (body.key !== undefined) change.key = requireConfigText(body.key,200);
        if (body.mode !== undefined) {
          if (body.mode === 'CLEAR') {
            if (Object.hasOwn(body,'value') || Object.hasOwn(body,'secretRef')) throw new TenantError('INVALID_INPUT');
            change.setting = { mode:'CLEAR' };
          } else if (body.mode === 'SET') {
            if (Object.hasOwn(body,'secretRef')) {
              if (Object.hasOwn(body,'value')) throw new TenantError('INVALID_INPUT');
              change.secretRef = body.secretRef;
            } else {
              if (!Object.hasOwn(body,'value')) throw new TenantError('INVALID_INPUT');
              change.setting = { mode:'SET',value:body.value };
            }
          } else throw new TenantError('INVALID_INPUT');
        } else if (Object.hasOwn(body,'value') || Object.hasOwn(body,'secretRef')) throw new TenantError('INVALID_INPUT');
      }
      const node = await service.patchNode(invocation.actor,{ scope:{type:'TENANT',tenantId:invocation.path.tenantId},nodeId:current.id,
        expectedNodeVersion,expectedScopeVersion:scopeVersion,requestId:invocation.requestId,change:change as never });
      return { status:200,body:configNodeDto(node) };
    },
    delete_api_v1_tenants_tenantId_configs_recordId_: async invocation => {
      const expectedNodeVersion = parseIfMatchVersion(invocation.headers['If-Match']);
      const { node: current, scopeVersion } = await service.getTenantConfigNodeForManagement(invocation.actor,invocation.path.tenantId,invocation.path.recordId);
      const scope = { type:'TENANT' as const,tenantId:invocation.path.tenantId };
      if (current.type === 'GROUP') {
        const node = await service.deleteGroup(invocation.actor,{scope,groupId:current.id,expectedNodeVersion,expectedScopeVersion:scopeVersion,requestId:invocation.requestId});
        return {status:200,body:configNodeDto(node)};
      }
      await service.unsetValue(invocation.actor,{scope,nodeId:current.id,expectedNodeVersion,expectedScopeVersion:scopeVersion,requestId:invocation.requestId});
      return {status:200,body:{id:current.id,deleted:true as const,requestId:invocation.requestId}};
    },
    get_api_v1_tenants_tenantId_configs: async invocation => {
      const page = await service.listPage(invocation.actor, { type: 'TENANT', tenantId: invocation.path.tenantId },
        invocation.query?.limit ?? 20, invocation.query?.cursor);
      return { status: 200, body: { items: page.items.map(configNodeDto), nextCursor: page.nextCursor, requestId: invocation.requestId } };
    },
    get_api_v1_tenants_tenantId_effective_configs: async invocation => {
      const page = await service.listEffectivePage(invocation.actor,invocation.path.tenantId,invocation.query?.limit ?? 20,invocation.query?.cursor);
      return { status:200,body:{items:page.items.map(resolvedConfigDto),nextCursor:page.nextCursor,requestId:invocation.requestId} };
    },
  } satisfies TenantConfigApiHandlers;
}

function configCreateIdempotency(tenantId:string, body:Record<string,unknown>, key:unknown) {
  if (typeof key !== 'string' || !key.trim() || key.trim() !== key || key.length > 200) throw new TenantError('INVALID_INPUT');
  const intent = {
    version:1,operation:'config.node.create',tenantId,type:body.type,name:body.name,
    parentId:body.parentId ?? null,orderKey:body.orderKey ?? body.name,expectedVersion:body.expectedVersion ?? null,
    ...(body.type === 'VALUE' ? { namespace:body.namespace,key:body.key,mode:body.mode } : {}),
    ...(Object.hasOwn(body,'value') ? { value:body.value } : {}),
    ...(Object.hasOwn(body,'secretRef') ? { secretRef:body.secretRef } : {}),
  };
  return { key,inputHash:createHash('sha256').update(JSON.stringify(intent),'utf8').digest('hex') };
}

function requireConfigText(value:unknown,maxLength:number):string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > maxLength) throw new TenantError('INVALID_INPUT');
  return value;
}
function requirePositiveVersion(value:unknown):number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 2_147_483_647) throw new TenantError('INVALID_INPUT');
  return value as number;
}

function configNodeDto(node: ConfigNode): Record<string, unknown> {
  const base = { id: node.id, version: node.version, state: node.state, type: node.type,
    parentId: node.parentId, name: node.name, orderKey: node.orderKey };
  if (node.type === 'GROUP') return { ...base, secretConfigured: false };
  return { ...base, namespace: node.namespace, key: node.key, mode: node.setting.mode,
    secretConfigured: node.secretConfigured === true,
    ...(!node.secretConfigured && node.setting.mode === 'SET' ? { value: node.setting.value } : {}) };
}

function resolvedConfigDto(config: ResolvedConfig): Record<string, unknown> {
  const setting = config.setting;
  return { namespace:config.namespace,key:config.key,mode:config.secretConfigured ? 'SET' : setting!.mode,
    sourceScope:config.sourceTenantId === null ? 'PLATFORM' : 'TENANT',sourceTenantId:config.sourceTenantId,
    inheritancePath:config.inheritancePath,configVersion:config.version,secretConfigured:config.secretConfigured === true,
    originNodeId:config.originNodeId,
    ...(!config.secretConfigured && setting?.mode === 'SET' ? { value:setting.value } : {}) };
}
export type TenantThirdMappingApiOperationId = 'get_api_v1_tenants_tenantId_third_party_mappings'
  | 'get_api_v1_tenants_tenantId_effective_third_party_mappings'
  | 'post_api_v1_tenants_tenantId_third_party_mappings'
  | 'patch_api_v1_tenants_tenantId_third_party_mappings_recordId_'
  | 'delete_api_v1_tenants_tenantId_third_party_mappings_recordId_';
export type TenantThirdMappingApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantThirdMappingApiOperationId>;
export type TenantMembershipApiOperationId = 'post_api_v1_tenants_tenantId_members' | 'get_api_v1_tenants_tenantId_members'
  | 'patch_api_v1_tenants_tenantId_members_recordId_' | 'delete_api_v1_tenants_tenantId_members_recordId_';
export type TenantMembershipApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantMembershipApiOperationId>;
export type TenantAccessGrantApiOperationId = 'post_api_v1_tenants_tenantId_access_grants' | 'get_api_v1_tenants_tenantId_access_grants'
  | 'patch_api_v1_tenants_tenantId_access_grants_recordId_' | 'delete_api_v1_tenants_tenantId_access_grants_recordId_';
export type TenantAccessGrantApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantAccessGrantApiOperationId>;
export type PlatformRegistryApiOperationId = 'get_api_v1_platform_modules' | 'post_api_v1_platform_modules'
  | 'patch_api_v1_platform_modules_recordId_' | 'delete_api_v1_platform_modules_recordId_' | 'get_api_v1_platform_datasources'
  | 'post_api_v1_platform_datasources' | 'patch_api_v1_platform_datasources_recordId_' | 'delete_api_v1_platform_datasources_recordId_'
  | 'post_api_v1_platform_resources' | 'get_api_v1_platform_resources'
  | 'patch_api_v1_platform_resources_recordId_' | 'delete_api_v1_platform_resources_recordId_';
export type PlatformRegistryApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, PlatformRegistryApiOperationId>;
export type TenantModuleRouteApiOperationId = 'get_api_v1_tenants_tenantId_module_routes'
  | 'post_api_v1_tenants_tenantId_module_routes' | 'patch_api_v1_tenants_tenantId_module_routes_recordId_'
  | 'delete_api_v1_tenants_tenantId_module_routes_recordId_';
export type TenantModuleRouteApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantModuleRouteApiOperationId>;
export type TenantAdministratorApiOperationId = 'post_api_v1_tenants_tenantId_administrators' | 'get_api_v1_tenants_tenantId_administrators'
  | 'patch_api_v1_tenants_tenantId_administrators_recordId_' | 'delete_api_v1_tenants_tenantId_administrators_recordId_';
export type TenantAdministratorApiHandlers = Pick<TenantApiHandlerMap<TenantContext>, TenantAdministratorApiOperationId>;

/** Binds platform module paging to the fixed registry service and its bounded PostgreSQL keyset query. */
export function createPlatformRegistryApiHandlers(service: PgRegistryService): PlatformRegistryApiHandlers {
  return {
    post_api_v1_platform_modules: async invocation => {
      const body = invocation.body;
      const expectedTreeVersion = body.expectedVersion ?? await service.getTreeVersion(invocation.actor,'MODULE');
      const command = { parentId:body.parentId ?? null,name:body.name,orderKey:body.orderKey ?? body.code,
        expectedTreeVersion,code:body.code,serviceName:body.serviceName ?? null,description:null };
      // Hash only client intent so replay remains stable after unrelated tree mutations.
      const inputHash = createHash('sha256').update(JSON.stringify({ version:1,operation:'registry.module.create',
        parentId:body.parentId ?? null,code:body.code,name:body.name,orderKey:body.orderKey ?? body.code,
        serviceName:body.serviceName ?? null,expectedVersion:body.expectedVersion ?? null }),'utf8').digest('hex');
      const entry = await service.createModule(invocation.actor,command,{ requestId:invocation.requestId,
        idempotency:{ key:invocation.headers['Idempotency-Key'],inputHash } });
      return { status:201,body:moduleDto(entry.node) };
    },
    get_api_v1_platform_modules: async invocation => {
      const page = await service.listPage(invocation.actor, 'MODULE', invocation.query?.limit ?? 20, invocation.query?.cursor);
      return {
        status: 200,
        body: {
          items: page.items.map(moduleDto),
          nextCursor: page.nextCursor,
          requestId: invocation.requestId,
        },
      };
    },
    get_api_v1_platform_datasources: async invocation => {
      const page = await service.listDatasourceSourcesPage(invocation.actor, invocation.query?.limit ?? 20, invocation.query?.cursor);
      return { status:200, body:{
        items:page.items.map(datasourceDto), nextCursor:page.nextCursor, requestId:invocation.requestId,
      } };
    },
    post_api_v1_platform_datasources: async invocation => {
      const body = invocation.body;
      if (body.adapterType !== 'POSTGRES') throw new TenantError('INVALID_INPUT');
      const expectedTreeVersion = body.expectedVersion ?? await service.getTreeVersion(invocation.actor, 'DATASOURCE');
      const inputHash = createHash('sha256').update(JSON.stringify({ version:1,operation:'registry.datasource.create',
        parentId:body.parentId ?? null,name:body.name,orderKey:body.orderKey ?? body.name,adapterType:body.adapterType,
        poolPolicy:body.poolPolicy ?? null,secretRef:body.secretRef,expectedVersion:body.expectedVersion ?? null }), 'utf8').digest('hex');
      const entry = await service.createDatasourceSourceWithSecretRef(invocation.actor, {
        parentId:body.parentId ?? null,name:body.name,orderKey:body.orderKey ?? body.name,expectedTreeVersion,
        adapterType:body.adapterType,poolPolicy:body.poolPolicy,description:null,
      }, body.secretRef as OpaqueSecretRef, {
        requestId:invocation.requestId,idempotency:{key:invocation.headers['Idempotency-Key'],inputHash},
      });
      return { status:201,body:datasourceDto(requireDatasourceSource(entry.node)) };
    },
    patch_api_v1_platform_datasources_recordId_: async invocation => {
      const body = invocation.body;
      if (body.adapterType !== undefined && body.adapterType !== 'POSTGRES') throw new TenantError('INVALID_INPUT');
      const command = {
        id: invocation.path.recordId,
        expectedNodeVersion: body.expectedVersion,
        expectedTreeVersion: await service.getTreeVersion(invocation.actor, 'DATASOURCE'),
        requestId: invocation.requestId,
        ...(body.parentId === undefined ? {} : { parentId:body.parentId }),
        ...(body.name === undefined ? {} : { name:body.name }),
        ...(body.orderKey === undefined ? {} : { orderKey:body.orderKey }),
        ...(body.adapterType === undefined ? {} : { adapterType:body.adapterType }),
        ...(body.poolPolicy === undefined ? {} : { poolPolicy:body.poolPolicy }),
      };
      const entry = body.secretRef === undefined
        ? await service.updateDatasource(invocation.actor, command)
        : await service.updateDatasourceWithSecretRef(invocation.actor, command,
          body.secretRef as OpaqueSecretRef);
      return { status:200,body:datasourceDto(requireDatasourceSource(entry.node)) };
    },
    delete_api_v1_platform_datasources_recordId_: async invocation => {
      const entry = await service.deleteDatasource(invocation.actor, {
        id: invocation.path.recordId,
        expectedNodeVersion: parseIfMatchVersion(invocation.headers['If-Match']),
        expectedTreeVersion: await service.getTreeVersion(invocation.actor, 'DATASOURCE'),
        requestId: invocation.requestId,
      });
      return { status: 200, body: datasourceDto(requireDatasourceSource(entry.node)) };
    },
    post_api_v1_platform_resources: async invocation => {
      const body = invocation.body;
      const expectedTreeVersion = body.expectedVersion ?? await service.getTreeVersion(invocation.actor,'RESOURCE');
      const command = { parentId:body.parentId ?? null,name:body.label,orderKey:body.orderKey ?? body.code,
        expectedTreeVersion,code:body.code,clientType:body.clientType,resType:body.type,
        pagePath:body.pagePath ?? null,icon:body.icon ?? null,glyph:body.glyph ?? null,description:null };
      const inputHash = createHash('sha256').update(JSON.stringify({version:1,operation:'registry.resource.create',
        parentId:body.parentId ?? null,code:body.code,label:body.label,type:body.type,clientType:body.clientType,
        orderKey:body.orderKey ?? body.code,pagePath:body.pagePath ?? null,icon:body.icon ?? null,glyph:body.glyph ?? null,
        expectedVersion:body.expectedVersion ?? null}),'utf8').digest('hex');
      const entry = await service.createResource(invocation.actor,command,{requestId:invocation.requestId,
        idempotency:{key:invocation.headers['Idempotency-Key'],inputHash}});
      return {status:201,body:resourceDto(entry.node)};
    },
    get_api_v1_platform_resources: async invocation => {
      const page = await service.listPage(invocation.actor,'RESOURCE',invocation.query?.limit ?? 20,invocation.query?.cursor);
      return {status:200,body:{items:page.items.map(resourceDto),nextCursor:page.nextCursor,requestId:invocation.requestId}};
    },
    patch_api_v1_platform_resources_recordId_: async invocation => {
      const body = invocation.body;
      if (body.type !== undefined && body.type !== 'MENU' && body.type !== 'ACTION') throw new TenantError('INVALID_INPUT');
      const entry = await service.updateResource(invocation.actor,{id:invocation.path.recordId,
        expectedNodeVersion:body.expectedVersion,expectedTreeVersion:await service.getTreeVersion(invocation.actor,'RESOURCE'),
        requestId:invocation.requestId,
        ...(body.parentId === undefined ? {} : {parentId:body.parentId}),
        ...(body.label === undefined ? {} : {name:body.label}),
        ...(body.orderKey === undefined ? {} : {orderKey:body.orderKey}),
        ...(body.code === undefined ? {} : {code:body.code}),
        ...(body.type === undefined ? {} : {resType:body.type}),
        ...(body.clientType === undefined ? {} : {clientType:body.clientType}),
        ...(body.pagePath === undefined ? {} : {pagePath:body.pagePath}),
        ...(body.icon === undefined ? {} : {icon:body.icon}),
        ...(body.glyph === undefined ? {} : {glyph:body.glyph})});
      return {status:200,body:resourceDto(entry.node)};
    },
    delete_api_v1_platform_resources_recordId_: async invocation => {
      const entry = await service.deleteResource(invocation.actor,{id:invocation.path.recordId,
        expectedNodeVersion:parseIfMatchVersion(invocation.headers['If-Match']),
        expectedTreeVersion:await service.getTreeVersion(invocation.actor,'RESOURCE'),requestId:invocation.requestId});
      return {status:200,body:resourceDto(entry.node)};
    },
    patch_api_v1_platform_modules_recordId_: async invocation => {
      const expectedTreeVersion = await service.getTreeVersion(invocation.actor,'MODULE');
      const body = invocation.body;
      const entry = await service.updateModule(invocation.actor,{ id:invocation.path.recordId,expectedNodeVersion:body.expectedVersion,
        expectedTreeVersion,requestId:invocation.requestId,
        ...(body.parentId === undefined ? {} : {parentId:body.parentId}),
        ...(body.name === undefined ? {} : {name:body.name}),
        ...(body.orderKey === undefined ? {} : {orderKey:body.orderKey}),
        ...(body.code === undefined ? {} : {code:body.code}),
        ...(body.serviceName === undefined ? {} : {serviceName:body.serviceName}) });
      return { status:200,body:moduleDto(entry.node) };
    },
    delete_api_v1_platform_modules_recordId_: async invocation => {
      const expectedTreeVersion = await service.getTreeVersion(invocation.actor,'MODULE');
      const entry = await service.deleteModule(invocation.actor,{ id:invocation.path.recordId,
        expectedNodeVersion:parseIfMatchVersion(invocation.headers['If-Match']),expectedTreeVersion,requestId:invocation.requestId });
      return { status:200,body:moduleDto(entry.node) };
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, PlatformRegistryApiOperationId>;
}

function moduleDto(node: RegistryNode) {
  if (node.category !== 'MODULE') throw new TenantError('CONFLICT');
  return { id:node.id,version:node.version,state:node.state,parentId:node.parentId,name:node.name,orderKey:node.orderKey,
    ...(node.code === null ? {} : {code:node.code}),...(node.serviceName === null ? {} : {serviceName:node.serviceName}) };
}

function resourceDto(node: RegistryNode) {
  if (node.category !== 'RESOURCE' || node.resType !== null && node.resType !== 'MENU' && node.resType !== 'ACTION') throw new TenantError('CONFLICT');
  return {id:node.id,version:node.version,state:node.state,parentId:node.parentId,label:node.name,
    ...(node.code === null || node.code === undefined ? {} : {code:node.code}),
    ...(node.resType === null || node.resType === undefined ? {} : {type:node.resType}),
    ...(node.clientType === null || node.clientType === undefined ? {} : {clientType:node.clientType}),
    ...(node.pagePath === null || node.pagePath === undefined ? {} : {pagePath:node.pagePath}),
    ...(node.icon === null || node.icon === undefined ? {} : {icon:node.icon}),
    ...(node.glyph === null || node.glyph === undefined ? {} : {glyph:node.glyph}),orderKey:node.orderKey};
}

function requireDatasourceSource(node: RegistryNode): DatasourceSourceNode {
  if (node.category !== 'DATASOURCE' || node.nodeType !== 'SOURCE') throw new TenantError('INVALID_TREE');
  return node;
}

function datasourceDto(node: DatasourceSourceNode) {
  if (node.category !== 'DATASOURCE' || node.nodeType !== 'SOURCE' || node.adapterType !== 'POSTGRES') throw new TenantError('CONFLICT');
  return { id:node.id,version:node.version,state:node.state,parentId:node.parentId,name:node.name,orderKey:node.orderKey,
    adapterType:'POSTGRES',...(node.poolPolicy === undefined ? {} : {poolPolicy:node.poolPolicy}),secretConfigured:node.secretConfigured };
}

function thirdMappingDto(mapping: ThirdPartyTenantMapping) {
  return { id:mapping.id,version:mapping.version,state:mapping.state,
    ...(mapping.systemCode == null ? {} : {systemCode:requiredDtoText(mapping.systemCode)}),
    ...(mapping.systemName == null ? {} : {systemName:requiredDtoText(mapping.systemName)}),
    ...(mapping.parameterName == null ? {} : {parameterName:requiredDtoText(mapping.parameterName)}),
    ...(mapping.externalTenantId == null ? {} : {externalTenantId:requiredDtoText(mapping.externalTenantId)}),
    ...(mapping.externalTenantCode == null ? {} : {externalTenantCode:requiredDtoText(mapping.externalTenantCode)}),
    ...(mapping.externalTenantName == null ? {} : {externalTenantName:requiredDtoText(mapping.externalTenantName)}),
    ...(mapping.description == null ? {} : {description:mapping.description}),
    ...(mapping.secretConfigured === undefined ? {} : {secretConfigured:mapping.secretConfigured}) };
}

/** Binds tenant route paging to the fixed PG facade and a tenant-bound keyset cursor. */
export function createTenantModuleRouteApiHandlers(service: PgDatasourceBindingService): TenantModuleRouteApiHandlers {
  return {
    post_api_v1_tenants_tenantId_module_routes: async invocation => {
      const body=invocation.body;
      const tenantId=invocation.path.tenantId;
      const command={tenantId,moduleId:body.moduleId,alias:body.alias,sourceId:body.sourceId ?? null,
        fallbackOrder:body.fallbackOrder,isDefault:body.isDefault ?? false,buildState:null,
        ...(body.poolOverride === undefined ? {} : {poolPolicyOverride:body.poolOverride})};
      const inputHash=createHash('sha256').update(JSON.stringify({version:1,operation:'tenant.module-route.create',
        tenantId,moduleId:body.moduleId,alias:body.alias,sourceId:body.sourceId ?? null,
        fallbackOrder:body.fallbackOrder,isDefault:body.isDefault ?? false,poolOverride:body.poolOverride ?? null}),'utf8').digest('hex');
      const created=await service.create(invocation.actor,command,{requestId:invocation.requestId,
        idempotency:{key:invocation.headers['Idempotency-Key'],inputHash}});
      return {status:201,body:moduleRouteDto(created)};
    },
    get_api_v1_tenants_tenantId_module_routes: async invocation => {
      const page = await service.listPage(invocation.actor,invocation.path.tenantId,invocation.query?.limit ?? 20,invocation.query?.cursor);
      return { status:200,body:{ items:page.items.map(moduleRouteDto),nextCursor:page.nextCursor,requestId:invocation.requestId } };
    },
    patch_api_v1_tenants_tenantId_module_routes_recordId_: async invocation => {
      const {tenantId,recordId}=invocation.path;
      const body=invocation.body;
      const current=await service.getForManagement(invocation.actor,tenantId,recordId);
      const updated=await service.update(invocation.actor,{tenantId,bindingId:recordId,expectedVersion:body.expectedVersion,
        moduleId:body.moduleId ?? current.moduleId,alias:body.alias ?? current.alias,
        sourceId:body.sourceId === undefined ? current.sourceId : body.sourceId,
        fallbackOrder:body.fallbackOrder ?? current.fallbackOrder,isDefault:body.isDefault ?? current.isDefault,
        buildState:current.buildState,
        ...(body.poolOverride === undefined
          ? (current.poolPolicyOverride === undefined ? {} : {poolPolicyOverride:current.poolPolicyOverride})
          : {poolPolicyOverride:body.poolOverride}),requestId:invocation.requestId});
      return {status:200,body:moduleRouteDto(updated)};
    },
    delete_api_v1_tenants_tenantId_module_routes_recordId_: async invocation => {
      const {tenantId,recordId}=invocation.path;
      const expectedVersion=parseIfMatchVersion(invocation.headers['If-Match']);
      const disabled=await service.disable(invocation.actor,{tenantId,bindingId:recordId,expectedVersion,requestId:invocation.requestId});
      return {status:200,body:moduleRouteDto(disabled)};
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, TenantModuleRouteApiOperationId>;
}

/** Binds tenant-scoped administrator grants to the fixed Core/PostgreSQL service. */
export function createTenantAdministratorApiHandlers(service: PgAdministratorService): TenantAdministratorApiHandlers {
  return {
    get_api_v1_tenants_tenantId_administrators: async invocation => {
      const page = await service.listTenantAdministrators(invocation.actor, invocation.path.tenantId,
        invocation.query?.limit ?? 20, invocation.query?.cursor);
      return { status: 200, body: { items: page.items.map(administratorDto), nextCursor: page.nextCursor, requestId: invocation.requestId } };
    },
    post_api_v1_tenants_tenantId_administrators: async invocation => {
      const { tenantId } = invocation.path;
      const body = invocation.body;
      const command = { subjectId: body.subjectId, scope: { type: 'SUBTREE' as const, tenantId },
        actions: body.managementActions, isOwner: false };
      const inputHash = createHash('sha256').update(JSON.stringify({ version: 1, operation: 'administrator.grant',
        tenantId, subjectId: body.subjectId, managementActions: body.managementActions }), 'utf8').digest('hex');
      const grant = await service.grantAdministrator(invocation.actor, command, {
        requestId: invocation.requestId,
        idempotency: { key: invocation.headers['Idempotency-Key'], inputHash },
      });
      return { status: 201, body: administratorDto(grant) };
    },
    patch_api_v1_tenants_tenantId_administrators_recordId_: async invocation => {
      const body = invocation.body;
      const grant = await service.updateAdministrator(invocation.actor, invocation.path.recordId, {
        tenantId: invocation.path.tenantId, expectedVersion: body.expectedVersion, requestId: invocation.requestId,
        ...(body.subjectId === undefined ? {} : { subjectId: body.subjectId }),
        ...(body.managementActions === undefined ? {} : { actions: body.managementActions }),
      });
      return { status: 200, body: administratorDto(grant) };
    },
    delete_api_v1_tenants_tenantId_administrators_recordId_: async invocation => {
      const grant = await service.revokeAdministrator(invocation.actor, invocation.path.recordId, {
        tenantId: invocation.path.tenantId, expectedVersion: parseIfMatchVersion(invocation.headers['If-Match']), requestId: invocation.requestId,
      });
      return { status: 200, body: administratorDto(grant) };
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, TenantAdministratorApiOperationId>;
}

function administratorDto(grant: AdministratorGrant) {
  return { id: grant.id, version: grant.version, state: grant.state, subjectId: grant.subjectId, managementActions: [...grant.actions] };
}

function moduleRouteDto(binding: DatasourceBinding) {
  return { id:binding.id,version:binding.version,state:binding.state,alias:binding.alias,moduleId:binding.moduleId,sourceId:binding.sourceId,
    fallbackOrder:binding.fallbackOrder,isDefault:binding.isDefault,
    ...(binding.matchedRule === undefined ? {} : {matchedRule:binding.matchedRule}),
    ...(binding.poolPolicyOverride === undefined ? {} : {poolOverride:binding.poolPolicyOverride}) };
}

/** Binds tenant collection, detail and tree operations to fixed Core/PostgreSQL facades. */
export function createTenantRegistryApiHandlers(service: PgTenantRegistryService): TenantRegistryApiHandlers {
  return {
    get_api_v1_tenants: async invocation => {
      const { limit, cursor, ...filters } = invocation.query ?? {};
      const page = await service.listManaged(invocation.actor, limit ?? 20, cursor, filters);
      return { status: 200, body: { ...page, requestId: invocation.requestId } };
    },
    get_api_v1_tenants_tenantId_: async invocation => ({
      status: 200,
      body: await service.getTenant(invocation.actor, invocation.path.tenantId),
    }),
    patch_api_v1_tenants_tenantId_: async invocation => ({
      status: 200,
      body: await service.updateTenantMetadata(invocation.actor, invocation.path.tenantId, {
        ...invocation.body, requestId: invocation.requestId,
      }),
    }),
    get_api_v1_tenants_tenantId_tree: async invocation => {
      const page = await service.listTreePage(invocation.actor, invocation.path.tenantId, invocation.query.relation,
        invocation.query.includeSelf ?? false, invocation.query.limit ?? 20, invocation.query.cursor);
      return { status: 200, body: { ...page, requestId: invocation.requestId } };
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, TenantRegistryApiOperationId>;
}

/** Binds activation state transitions to the fixed Core/PostgreSQL lifecycle facade. */
export function createTenantLifecycleApiHandlers(service: PgTenantLifecycleService): TenantLifecycleApiHandlers {
  return {
    post_api_v1_tenants_tenantId_archive: async invocation => {
      const idempotency = lifecycleIdempotency('archive', invocation.path.tenantId, invocation.body.expectedVersion, invocation.headers['Idempotency-Key']);
      return { status: 200, body: await service.archive(invocation.actor, invocation.path.tenantId,
        invocation.body.expectedVersion, invocation.requestId, idempotency) };
    },
    post_api_v1_tenants_tenantId_restore: async invocation => {
      const idempotency = lifecycleIdempotency('restore', invocation.path.tenantId, invocation.body.expectedVersion, invocation.headers['Idempotency-Key']);
      return { status: 200, body: await service.restore(invocation.actor, invocation.path.tenantId,
        invocation.body.expectedVersion, invocation.requestId, idempotency) };
    },
    post_api_v1_tenants_tenantId_purge_previews: async invocation => {
      const idempotency = lifecycleIdempotency('preparePurge', invocation.path.tenantId, invocation.body.expectedVersion, invocation.headers['Idempotency-Key']);
      const preview = await service.preparePurge(invocation.actor, invocation.path.tenantId,
        invocation.body.expectedVersion, invocation.requestId, idempotency);
      return { status: 200, body: { confirmationId: preview.confirmationId, tenantId: preview.tenantId,
        version: preview.expectedTenantVersion, eligibleAt: preview.purgeEligibleAt, expiresAt: preview.expiresAt,
        requestId: invocation.requestId } };
    },
    post_api_v1_tenants_tenantId_purge_jobs: async invocation => {
      if (invocation.body.confirmTenantId !== invocation.path.tenantId) throw new TenantError('INVALID_INPUT');
      const idempotency = lifecycleIdempotency('confirmPurge', invocation.path.tenantId, invocation.body.expectedVersion,
        invocation.headers['Idempotency-Key'], { confirmationId: invocation.body.confirmationId, confirmTenantId: invocation.body.confirmTenantId });
      const request = await service.confirmPurge(invocation.actor, invocation.body.confirmationId, {
        tenantId: invocation.path.tenantId, expectedTenantVersion: invocation.body.expectedVersion,
        requestId: invocation.requestId, idempotency,
      });
      return { status: 202, body: { id: request.workflowId, state: request.state, version: request.version,
        requestId: request.requestId ?? invocation.requestId } };
    },
    post_api_v1_tenants_tenantId_activate: async invocation => {
      const idempotency = lifecycleIdempotency('activate', invocation.path.tenantId, invocation.body.expectedVersion, invocation.headers['Idempotency-Key']);
      return { status: 200, body: await service.activate(invocation.actor, invocation.path.tenantId,
        invocation.body.expectedVersion, invocation.requestId, idempotency) };
    },
    post_api_v1_tenants_tenantId_deactivate: async invocation => {
      const idempotency = lifecycleIdempotency('deactivate', invocation.path.tenantId, invocation.body.expectedVersion, invocation.headers['Idempotency-Key']);
      return { status: 200, body: await service.deactivate(invocation.actor, invocation.path.tenantId,
        invocation.body.expectedVersion, invocation.requestId, idempotency) };
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, TenantLifecycleApiOperationId>;
}

/** Binds the tenant audit page to the fixed, read-only PostgreSQL audit query service. */
export function createTenantAuditApiHandlers(service: PgTenantAuditQueryService): TenantAuditApiHandlers {
  return {
    get_api_v1_tenants_tenantId_audit: async invocation => {
      const page = await service.list(invocation.actor, {
        tenantId: invocation.path.tenantId,
        limit: invocation.query?.limit ?? 20,
        ...(invocation.query?.cursor === undefined ? {} : { cursor: invocation.query.cursor }),
        ...(invocation.query?.action === undefined ? {} : { action: invocation.query.action }),
        ...(invocation.query?.eventType === undefined ? {} : { eventType: invocation.query.eventType }),
        ...(invocation.query?.from === undefined ? {} : { from: invocation.query.from }),
        ...(invocation.query?.to === undefined ? {} : { to: invocation.query.to }),
      });
      return {
        status: 200,
        body: {
          items: page.items.map(entry => ({
            eventId: entry.eventId,
            actorId: entry.actorId,
            action: entry.action,
            targetId: entry.aggregateId,
            occurredAt: entry.occurredAt,
          })),
          nextCursor: page.nextCursor,
          requestId: invocation.requestId,
        },
      };
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, TenantAuditApiOperationId>;
}

/** Binds the tenant-scoped third-party mapping page to the bounded PostgreSQL query. */
export function createTenantThirdMappingApiHandlers(service: PgThirdMappingService): TenantThirdMappingApiHandlers {
  return {
    post_api_v1_tenants_tenantId_third_party_mappings: async invocation => {
      const { secretRef, ...input } = invocation.body;
      const command = { ...input, tenantId:invocation.path.tenantId };
      const idempotency = thirdMappingCreateIdempotency(invocation.path.tenantId, input, secretRef,
        invocation.headers['Idempotency-Key']);
      const mapping = secretRef === undefined
        ? await service.register(invocation.actor, command, { requestId:invocation.requestId, idempotency })
        : await service.registerWithSecretRef(invocation.actor, command,
          secretRef as OpaqueSecretRef, { requestId:invocation.requestId, idempotency });
      return { status:201,body:thirdMappingDto(mapping) };
    },
    patch_api_v1_tenants_tenantId_third_party_mappings_recordId_: async invocation => {
      const { expectedVersion, secretRef, ...patch } = invocation.body;
      const typedPatch = { ...patch, ...(secretRef === undefined ? {} : { secretRef: secretRef as OpaqueSecretRef }) };
      const mapping = await service.updateById(invocation.actor, invocation.path.tenantId, invocation.path.recordId,
        typedPatch, expectedVersion, { requestId:invocation.requestId });
      return { status:200,body:thirdMappingDto(mapping) };
    },
    delete_api_v1_tenants_tenantId_third_party_mappings_recordId_: async invocation => {
      const mapping = await service.disableById(invocation.actor, invocation.path.tenantId,
        invocation.path.recordId, parseIfMatchVersion(invocation.headers['If-Match']), { requestId:invocation.requestId });
      return { status:200,body:thirdMappingDto(mapping) };
    },
    get_api_v1_tenants_tenantId_effective_third_party_mappings: async invocation => {
      const page = await service.listEffectivePage(invocation.actor, invocation.path.tenantId,
        invocation.query?.limit ?? 20, invocation.query?.cursor);
      return {
        status: 200,
        body: {
          items: page.items.map(({ mapping }) => thirdMappingDto(mapping)),
          nextCursor: page.nextCursor,
          requestId: invocation.requestId,
        },
      };
    },
    get_api_v1_tenants_tenantId_third_party_mappings: async invocation => {
      const page = await service.listPage(invocation.actor, invocation.path.tenantId,
        invocation.query?.limit ?? 20, invocation.query?.cursor);
      return {
        status: 200,
        body: {
          items: page.items.map(thirdMappingDto),
          nextCursor: page.nextCursor,
          requestId: invocation.requestId,
        },
      };
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, TenantThirdMappingApiOperationId>;
}

function thirdMappingCreateIdempotency(tenantId: string, input: Record<string, unknown>, secretRef: unknown, key: unknown) {
  if (typeof key !== 'string' || !key.trim() || key.trim() !== key || key.length > 200) throw new TenantError('INVALID_INPUT');
  const canonical = {
    version: 1, operation: 'third-mapping.create', tenantId,
    systemCode: input.systemCode, externalTenantId: input.externalTenantId,
    systemName: input.systemName ?? null, parameterName: input.parameterName ?? null,
    externalTenantCode: input.externalTenantCode ?? null, externalTenantName: input.externalTenantName ?? null,
    description: input.description ?? null, secretRef: secretRef ?? null,
  };
  return { key, inputHash: createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex') };
}

/** Binds membership creation with transactionally stored request replay. */
export function createTenantMembershipApiHandlers(service: PgMembershipService): TenantMembershipApiHandlers {
  return {
    get_api_v1_tenants_tenantId_members: async invocation => {
      const page = await service.listTenantMembers(invocation.actor, invocation.path.tenantId,
        invocation.query?.limit ?? 20, invocation.query?.cursor);
      return {
        status: 200,
        body: {
          items: page.items.map(member => ({ id: member.subjectId, subjectId: member.subjectId,
            state: member.state === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE', version: member.version })),
          nextCursor: page.nextCursor,
          requestId: invocation.requestId,
        },
      };
    },
    post_api_v1_tenants_tenantId_members: async invocation => {
      const tenantId = invocation.path.tenantId;
      const subjectId = invocation.body.subjectId;
      const key = invocation.headers['Idempotency-Key'];
      const inputHash = createHash('sha256').update(JSON.stringify({
        version: 1, operation: 'member.add', tenantId, subjectId,
      }), 'utf8').digest('hex');
      const member = await service.addMember(invocation.actor, tenantId, subjectId, {
        requestId: invocation.requestId,
        idempotency: { key, inputHash },
      });
      return {
        status: 201,
        body: {
          id: member.subjectId,
          subjectId: member.subjectId,
          state: member.state === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
          version: member.version,
        },
      };
    },
    patch_api_v1_tenants_tenantId_members_recordId_: async invocation => {
      const body = invocation.body as Record<string,unknown>;
      const result = await service.patchMember(invocation.actor,invocation.path.tenantId,invocation.path.recordId,{
        expectedVersion:requirePositiveVersion(body.expectedVersion),
        ...(body.subjectId === undefined ? {} : {subjectId:requireConfigText(body.subjectId,200)}),
        ...(body.state === undefined ? {} : {state:body.state as 'ACTIVE'|'INACTIVE'}),
        requestId:invocation.requestId,
      });
      if (result.status === 'COMPLETE') {
        if (!result.value) throw new TenantError('CONFLICT');
        return {status:200,body:{id:result.value.subjectId,subjectId:result.value.subjectId,
          state:result.value.state === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',version:result.value.version}};
      }
      return {status:202,body:{id:result.intentId,state:'PENDING',version:1,requestId:result.requestId ?? invocation.requestId,
        attempt:0,step:'WAIT_FOR_PERMIT_DRAIN',type:'MEMBERSHIP_UPDATE',tenantId:invocation.path.tenantId}};
    },
    delete_api_v1_tenants_tenantId_members_recordId_: async invocation => {
      const expectedVersion = parseIfMatchVersion(invocation.headers['If-Match']);
      const result = await service.removeMember(invocation.actor, invocation.path.tenantId, invocation.path.recordId,
        { expectedVersion, requestId: invocation.requestId });
      if (result.status === 'COMPLETE') {
        if (!result.value) throw new TenantError('CONFLICT');
        return { status: 200, body: {
          id: result.value.subjectId,
          subjectId: result.value.subjectId,
          state: result.value.state === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
          version: result.value.version,
        } };
      }
      return { status: 202, body: {
        id: result.intentId,
        state: 'PENDING',
        version: 1,
        requestId: invocation.requestId,
      } };
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, TenantMembershipApiOperationId>;
}

/** Binds grant issuance to the fixed Core/PostgreSQL service and records request replay atomically. */
export function createTenantAccessGrantApiHandlers(service: PgAccessGrantIssuanceService, administration: PgAccessGrantAdministrationService): TenantAccessGrantApiHandlers {
  return {
    get_api_v1_tenants_tenantId_access_grants: async invocation => {
      const page = await administration.listTenantGrants(invocation.actor, invocation.path.tenantId,
        invocation.query?.limit ?? 20, invocation.query?.cursor);
      return {
        status: 200,
        body: {
          items: page.items.map(grant => ({
            id: grant.id,
            subjectId: grant.subjectId,
            targetTenantId: grant.targetTenantId,
            resource: grant.resource,
            actions: grant.actions,
            includeDescendants: grant.includeDescendants,
            expiresAt: grant.expiresAt,
            state: grant.state,
            version: grant.version,
          })),
          nextCursor: page.nextCursor,
          requestId: invocation.requestId,
        },
      };
    },
    post_api_v1_tenants_tenantId_access_grants: async invocation => {
      if (invocation.body.targetTenantId !== invocation.path.tenantId) throw new TenantError('INVALID_INPUT');
      const command = {
        subjectId: invocation.body.subjectId,
        targetTenantId: invocation.body.targetTenantId,
        resource: invocation.body.resource,
        actions: invocation.body.actions,
        includeDescendants: invocation.body.includeDescendants ?? false,
        ...(invocation.body.expiresAt === undefined ? {} : { expiresAt: canonicalizeGrantExpiry(invocation.body.expiresAt) }),
      };
      const inputHash = createHash('sha256').update(JSON.stringify({ version: 1, operation: 'grant.issue', ...command }), 'utf8').digest('hex');
      const grant = await service.issueGrant(invocation.actor, command, {
        requestId: invocation.requestId,
        idempotency: { key: invocation.headers['Idempotency-Key'], inputHash },
      });
      return {
        status: 201,
        body: {
          id: grant.id,
          subjectId: grant.subjectId,
          targetTenantId: grant.targetTenantId,
          resource: grant.resource,
          actions: grant.actions,
          includeDescendants: grant.includeDescendants,
          expiresAt: grant.expiresAt,
          state: grant.state,
          version: grant.version,
        },
      };
    },
    patch_api_v1_tenants_tenantId_access_grants_recordId_: async invocation => {
      const result = await service.patchGrant(invocation.actor,invocation.path.recordId,{
        sourceTenantId:invocation.path.tenantId,expectedVersion:invocation.body.expectedVersion,requestId:invocation.requestId,
        ...(invocation.body.subjectId === undefined ? {} : {subjectId:invocation.body.subjectId}),
        ...(invocation.body.targetTenantId === undefined ? {} : {targetTenantId:invocation.body.targetTenantId}),
        ...(invocation.body.resource === undefined ? {} : {resource:invocation.body.resource}),
        ...(invocation.body.actions === undefined ? {} : {actions:invocation.body.actions}),
        ...(invocation.body.includeDescendants === undefined ? {} : {includeDescendants:invocation.body.includeDescendants}),
        ...(invocation.body.expiresAt === undefined ? {} : {expiresAt:invocation.body.expiresAt}),
      });
      if (result.status === 'PENDING') return {status:202,body:{id:result.intentId,state:'PENDING',version:1,
        requestId:result.requestId ?? invocation.requestId,attempt:0,step:'WAIT_FOR_PERMIT_DRAIN',type:'GRANT_UPDATE',tenantId:invocation.path.tenantId}};
      if (!result.value) throw new TenantError('CONFLICT');
      return {status:200,body:grantDto(result.value)};
    },
    delete_api_v1_tenants_tenantId_access_grants_recordId_: async invocation => {
      const expectedVersion = parseIfMatchVersion(invocation.headers['If-Match']);
      const result = await administration.revokeGrant(invocation.actor, invocation.path.recordId,
        { expectedVersion, targetTenantId: invocation.path.tenantId, requestId: invocation.requestId });
      if (result.status === 'COMPLETE') {
        if (!result.value) throw new TenantError('CONFLICT');
        const grant = result.value;
        return { status: 200, body: {
          id: grant.id,
          subjectId: grant.subjectId,
          targetTenantId: grant.targetTenantId,
          resource: grant.resource,
          actions: grant.actions,
          includeDescendants: grant.includeDescendants,
          expiresAt: grant.expiresAt,
          state: grant.state,
          version: grant.version,
        } };
      }
      return { status: 202, body: {
        id: result.intentId,
        state: 'PENDING',
        version: 1,
        requestId: invocation.requestId,
        attempt: 0,
        step: 'WAIT_FOR_PERMIT_DRAIN',
        type: 'GRANT_REVOKE',
        tenantId: invocation.path.tenantId,
      } };
    },
  } satisfies Pick<TenantApiHandlerMap<TenantContext>, TenantAccessGrantApiOperationId>;
}

function requiredDtoText(value: string): string {
  if (value.length < 1) throw new TenantError('CONFLICT');
  return value;
}

function grantDto(grant: AccessGrant) {
  return {id:grant.id,subjectId:grant.subjectId,targetTenantId:grant.targetTenantId,resource:grant.resource,
    actions:grant.actions,includeDescendants:grant.includeDescendants,expiresAt:grant.expiresAt,state:grant.state,version:grant.version};
}

function parseIfMatchVersion(value: string): number {
  const match = /^"([1-9][0-9]*)"$/.exec(value);
  const version = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(version) || version < 1 || version > 2_147_483_647) throw new TenantError('INVALID_INPUT');
  return version;
}

function lifecycleIdempotency(operation: 'activate' | 'deactivate' | 'archive' | 'restore' | 'preparePurge' | 'confirmPurge',
  tenantId: string, expectedVersion: number, key: string,
  details?: { readonly confirmationId: string; readonly confirmTenantId: string }) {
  const canonical = JSON.stringify({ version: 1, operation, tenantId, expectedVersion, ...details });
  return { key, inputHash: createHash('sha256').update(canonical, 'utf8').digest('hex') };
}

\n