import type { Clock, IsolationMigrationInput, IsolationMigrationProvider, IsolationMigrationRouteSnapshot, IsolationMigrationRunResult, TenantContext } from '@ts-foundation/tenant-core';
import { IsolationMigrationRunner, TenantError } from '@ts-foundation/tenant-core';
import type { IsolationMigrationLease } from '@ts-foundation/tenant-core';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { PgIsolationMigrationRepository } from './isolation-migration-repository.js';
import { PgSecurityBarrier } from './security-barrier.js';
import { snapshotTrustedTenantContext } from '@ts-foundation/tenant-runtime-node';

export interface PgIsolationMigrationServiceOptions {
  readonly provider: IsolationMigrationProvider;
  readonly datasetCatalog: IsolationMigrationDatasetCatalog;
  readonly targetSourceResolver?: IsolationMigrationTargetSourceResolver;
  readonly clock: Clock;
  readonly leaseMs: number;
}

/** 宿主按目标隔离模式为完整当前路由集选择目标source；不接受请求端路由快照。 */
export interface IsolationMigrationTargetSourceResolver {
  resolveTargetSourceIds(input: {
    readonly tenantId: string;
    readonly isolationMode: 'SHARED' | 'DEDICATED';
    readonly routes: readonly Omit<IsolationMigrationRouteSnapshot,'targetSourceId'>[];
    /** 用户请求的目标来源提示；宿主必须按自己的资源目录与策略校验后再返回路由映射。 */
    readonly requestedSourceId?: string;
  }): Promise<Readonly<Record<string,string>>>;
}

/** 宿主注册模块提供的固定数据集清单；不接受请求端表名或查询。 */
export interface IsolationMigrationDatasetCatalog {
  listDatasetIds(routeSnapshots: readonly IsolationMigrationRouteSnapshot[]): readonly string[];
}

/** PostgreSQL固定门面：每次推进一小步，调用方必须重新提供可信身份及当前lease。 */
export class PgIsolationMigrationService {
  private readonly repository: PgIsolationMigrationRepository;
  private readonly runner: IsolationMigrationRunner;
  private readonly datasetCatalog: IsolationMigrationDatasetCatalog;
  private readonly targetSourceResolver: IsolationMigrationTargetSourceResolver | undefined;
  private readonly clock: Clock;

  constructor(pool: Pool, options: PgIsolationMigrationServiceOptions) {
    if (!pool || typeof pool.connect !== 'function' || !options?.provider ||
      typeof options.provider.copyDataset !== 'function' || typeof options.provider.verifyDataset !== 'function' ||
      typeof options.provider.lookupCopy !== 'function' || typeof options.provider.verifyTarget !== 'function' ||
      typeof options.provider.lookupRollbackCopy !== 'function' || typeof options.provider.copyDatasetBack !== 'function'
      || typeof options.provider.verifyDatasetBack !== 'function' ||
      !options.datasetCatalog || typeof options.datasetCatalog.listDatasetIds !== 'function' ||
      options.targetSourceResolver !== undefined && typeof options.targetSourceResolver.resolveTargetSourceIds !== 'function' ||
      !options.clock || typeof options.clock.now !== 'function' ||
      !Number.isSafeInteger(options.leaseMs) || options.leaseMs < 100 || options.leaseMs > 300_000) {
      throw new TenantError('INVALID_INPUT');
    }
    this.datasetCatalog = options.datasetCatalog;
    this.targetSourceResolver = options.targetSourceResolver;
    this.clock = options.clock;
    this.repository = new PgIsolationMigrationRepository(pool, new PgSecurityBarrier(pool));
    this.runner = new IsolationMigrationRunner({ repository: this.repository, provider: options.provider,
      now: () => options.clock.now(), snapshotActor: snapshotTrustedTenantContext });
    this.leaseMs = options.leaseMs;
  }

  private readonly leaseMs: number;

  /** 从数据库读取并冻结完整活动路由，再用宿主resolver补齐目标source。 */
  async startForTenant(actor: TenantContext, input: {
    readonly tenantId: string;
    readonly isolationMode: 'SHARED' | 'DEDICATED';
    readonly expectedVersion: number;
    readonly sourceId?: string;
  }, idempotencyKey: string, requestId: string): Promise<{ id: string; requestId: string }> {
    if (!input || typeof input !== 'object' || !validText(input.tenantId,128)
      || !['SHARED','DEDICATED'].includes(input.isolationMode)
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
      || input.sourceId !== undefined && !validText(input.sourceId,128)) throw new TenantError('INVALID_INPUT');
    const requestPayload = { tenantId:input.tenantId,isolationMode:input.isolationMode,
      expectedVersion:input.expectedVersion,sourceId:input.sourceId ?? null };
    const replay = await this.repository.findExistingStart(actor,input.tenantId,idempotencyKey,requestPayload);
    if (replay) return replay;
    const routes = await this.repository.loadCurrentRouteSources(actor,input.tenantId,input.expectedVersion);
    if (!this.targetSourceResolver) throw new TenantError('INVALID_INPUT');
    const targets = await this.targetSourceResolver.resolveTargetSourceIds({
      tenantId:input.tenantId,isolationMode:input.isolationMode,routes,
      ...(input.sourceId === undefined ? {} : { requestedSourceId:input.sourceId }),
    });
    if (!targets || typeof targets !== 'object' || Array.isArray(targets)
      || Object.keys(targets).length !== routes.length
      || routes.some(route => !Object.hasOwn(targets,route.routeId) || !validText(targets[route.routeId],128))) {
      throw new TenantError('INVALID_INPUT');
    }
    const routeSnapshots: IsolationMigrationRouteSnapshot[] = routes.map(route => ({
      ...route,targetSourceId:targets[route.routeId]!,
    }));
    const datasetIds = this.datasetCatalog.listDatasetIds(routeSnapshots);
    if (!Array.isArray(datasetIds) || !datasetIds.length) throw new TenantError('INVALID_INPUT');
    return this.start(actor,{ id:randomUUID(),tenantId:input.tenantId,routeSnapshots,datasetIds,createdAt:this.clockNow(),
      targetIsolationMode:input.isolationMode,expectedTenantVersion:input.expectedVersion },idempotencyKey,requestId,requestPayload);
  }

  start(actor: TenantContext, input: IsolationMigrationInput, idempotencyKey: string, requestId?: string, requestPayload?: object): Promise<{ id: string; requestId: string }> {
    if (!input || typeof input !== 'object' || !Array.isArray(input.routeSnapshots) || !Array.isArray(input.datasetIds)) {
      throw new TenantError('INVALID_INPUT');
    }
    const registered = this.datasetCatalog.listDatasetIds(input.routeSnapshots);
    if (!Array.isArray(registered) || !registered.length || registered.some(id => typeof id !== 'string' || !id.trim() || id.trim() !== id)
      || new Set(registered).size !== registered.length || input.datasetIds.length !== registered.length
      || input.datasetIds.some(id => !registered.includes(id))) throw new TenantError('INVALID_INPUT');
    return this.repository.start(actor, { ...input, datasetIds: [...registered] }, idempotencyKey, requestId,requestPayload);
  }

  listForTenant(actor: TenantContext, tenantId: string, limit = 20, cursor?: string) {
    return this.repository.listForTenant(actor,tenantId,limit,cursor);
  }

  claim(actor: TenantContext, migrationId: string, owner: string): ReturnType<PgIsolationMigrationRepository['claim']> {
    return this.repository.claim(actor, migrationId, owner, this.leaseMs);
  }

  async requestRollback(actor: TenantContext, migrationId: string, owner: string): Promise<
    { status: 'CLAIMED'; lease: IsolationMigrationLease } | { status: 'BUSY' | 'CONFLICT' }> {
    const claim = await this.repository.claim(actor,migrationId,owner,this.leaseMs,true);
    if (claim.status !== 'CLAIMED') return { status: claim.status === 'BUSY' ? 'BUSY' : 'CONFLICT' };
    await this.runner.requestRollback(actor,migrationId,claim.lease);
    return claim;
  }

  resumeAuthorization(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<void> {
    return this.runner.restoreAuthorization(actor,migrationId,lease);
  }

  retryFailed(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<void> {
    return this.runner.retryFailed(actor,migrationId,lease);
  }

  runNext(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<IsolationMigrationRunResult> {
    return this.runner.runNext(actor, migrationId, lease);
  }

  private clockNow(): string { return this.clock.now(); }
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim() === value;
}
