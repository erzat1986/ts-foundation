import { TenantError } from '@ts-foundation/tenant-core';
import type { ResolvedRoute, TenantContext } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { Pool } from 'pg';
import { runScopedTransaction } from './data-scope.js';
import { PgManagementPolicy } from './management-policy.js';
import { PgSecurityBarrier } from './security-barrier.js';
import type { TransactionQuery } from './tenant-repository.js';

export type CommitEvidenceRoute = Pick<ResolvedRoute, 'routeId' | 'sourceId' | 'tenantId' | 'version'>;
type EffectState = 'STARTED' | 'UNKNOWN' | 'SUCCEEDED' | 'FAILED';

interface RoutedEffect {
  target_tenant_id: string;
  route_id: string | null;
  route_source_id: string | null;
  route_version: number | null;
  state: EffectState;
  authoritative_route_id: string | null;
  authoritative_tenant_id: string | null;
  authoritative_source_id: string | null;
  authoritative_route_version: number | null;
}

interface AuthorizedEffect {
  readonly tenantId: string;
  readonly route: CommitEvidenceRoute | null;
  readonly state: EffectState;
}

/**
 * 通过历史路由的提交标记对账。宿主必须用受信数据源注册表验证证据池对应的真实数据源。pool resolver与验证器
 * 是同步回调，必须非阻塞；JavaScript deadline不能中断它们执行期间的同步阻塞。
 * 未提供验证器或验证失败时拒绝采用该池，避免错误数据库中的同名标记伪造提交成功。
 */
export class PgDataEffectReconciler {
  private readonly barrier: PgSecurityBarrier;
  private readonly evidenceTimeoutMs: number;
  private readonly validateEvidencePool: ((pool: Pool, route: CommitEvidenceRoute) => boolean) | undefined;

  constructor(
    private readonly controlPool: Pool,
    /** 宿主返回历史路由的只读证据池。池由宿主管理。 */
    private readonly evidencePool: (route: CommitEvidenceRoute) => Pool | undefined,
    options: {
      lockTimeoutMs?: number;
      evidenceTimeoutMs?: number;
      /** 必须按可信 datasource registry/config 验证该池确属完整历史路由，不能仅比较 Pool 对象或复述 route。 */
      validateEvidencePool?: (pool: Pool, route: CommitEvidenceRoute) => boolean;
    } = {},
  ) {
    if (typeof evidencePool !== 'function') throw new TenantError('INVALID_INPUT');
    this.barrier = new PgSecurityBarrier(controlPool,
      options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs });
    this.evidenceTimeoutMs = options.evidenceTimeoutMs ?? 5000;
    this.validateEvidencePool = options.validateEvidencePool;
    if (!Number.isSafeInteger(this.evidenceTimeoutMs) || this.evidenceTimeoutMs < 1 || this.evidenceTimeoutMs > 2_147_483_647) {
      throw new TenantError('INVALID_INPUT');
    }
  }

  async reconcile(actor: TenantContext, effectId: string): Promise<Exclude<EffectState, 'STARTED'>> {
    assertTrustedContext(actor);
    if (typeof effectId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(effectId)) {
      throw new TenantError('INVALID_INPUT');
    }

    // 先在短事务内读取并授权，避免跨库等待时持有全局控制面锁。
    const initial = await this.readAuthorizedEffect(actor, effectId);
    if (initial.state === 'SUCCEEDED' || initial.state === 'FAILED') return initial.state;
    if (initial.route === null) {
      return this.barrier.withExclusiveTransaction(async query => {
        const current = await readAuthorizedEffect(query, actor, effectId);
        if (current.state === 'SUCCEEDED' || current.state === 'FAILED') return current.state;
        if (!sameRoute(current.route, initial.route)) throw new TenantError('VERSION_CONFLICT');
        if (current.state === 'STARTED') {
          await query("UPDATE foundation.security_effect SET state='UNKNOWN' WHERE id=$1 AND state='STARTED'", [effectId]);
        }
        return 'UNKNOWN';
      });
    }
    // 回调只拿到冻结快照；授权后的比较和 SQL 参数始终使用独立捕获值。
    const expectedRoute = routeSnapshot(initial.route);
    const callbackRoute = routeSnapshot(expectedRoute);

    let confirmed = false;
    const evidenceController = new AbortController();
    const evidenceDeadline = setTimeout(
      () => evidenceController.abort(new TenantError('DATA_CONNECTION_TIMEOUT')),
      this.evidenceTimeoutMs,
    );
    let pool: Pool | undefined;
    try {
      // 这两个宿主回调必须同步且非阻塞；JavaScript 定时器不能打断同步阻塞代码。
      pool = this.evidencePool(callbackRoute);
      // 解析器/验证器是宿主信任边界；其错误不能误当成远程证据库临时不可用。
      if (pool && (pool === this.controlPool || this.validateEvidencePool?.(pool, callbackRoute) !== true)) {
        throw new TenantError('INVALID_INPUT');
      }
    } catch (error) {
      clearTimeout(evidenceDeadline);
      throw error;
    }
    try {
      if (pool) {
        const evidence = await runScopedTransaction(
          pool,
          initial.tenantId,
          'READ',
          evidenceController.signal,
          query => query(
            `SELECT 1 FROM foundation_data.effect_commit WHERE effect_id=$1 AND tenant_id=$2
             AND route_id=$3 AND source_id=$4 AND route_version=$5`,
            [effectId, initial.tenantId, expectedRoute.routeId, expectedRoute.sourceId, expectedRoute.version],
          ),
          undefined,
          { acquireTimeoutMs: this.evidenceTimeoutMs, statementTimeoutMs: this.evidenceTimeoutMs },
        );
        confirmed = evidence.rowCount === 1;
      }
    } catch (error) {
      if (!isEvidenceUnavailable(error)) throw error;
    } finally {
      clearTimeout(evidenceDeadline);
    }

    // 再次读取授权和历史路由，避免慢查询期间身份、许可或 effect 路由发生变化。
    return this.barrier.withExclusiveTransaction(async query => {
      const current = await readAuthorizedEffect(query, actor, effectId);
      if (current.state === 'SUCCEEDED' || current.state === 'FAILED') return current.state;
      if (!sameRoute(current.route, expectedRoute)) throw new TenantError('VERSION_CONFLICT');

      if (!confirmed) {
        if (current.state === 'STARTED') {
          await query("UPDATE foundation.security_effect SET state='UNKNOWN' WHERE id=$1 AND state='STARTED'", [effectId]);
        }
        return 'UNKNOWN';
      }

      const updated = await query(
        "UPDATE foundation.security_effect SET state='SUCCEEDED' WHERE id=$1 AND state IN ('STARTED','UNKNOWN')",
        [effectId],
      );
      if (updated.rowCount !== 1) {
        const terminal = await readAuthorizedEffect(query, actor, effectId);
        if (terminal.state === 'SUCCEEDED' || terminal.state === 'FAILED') return terminal.state;
        throw new TenantError('VERSION_CONFLICT');
      }
      return 'SUCCEEDED';
    });
  }

  private readAuthorizedEffect(actor: TenantContext, effectId: string): Promise<AuthorizedEffect> {
    return this.barrier.withExclusiveTransaction(query => readAuthorizedEffect(query, actor, effectId));
  }
}

async function readAuthorizedEffect(
  query: TransactionQuery,
  actor: TenantContext,
  effectId: string,
): Promise<AuthorizedEffect> {
  const effect = (await query<RoutedEffect>(
    `SELECT effect.target_tenant_id,effect.route_id,effect.route_source_id,effect.route_version,effect.state,
            route.id AS authoritative_route_id,binding.tenant_id AS authoritative_tenant_id,
            route.source_id AS authoritative_source_id,route.version AS authoritative_route_version
       FROM foundation.security_effect effect
       LEFT JOIN foundation.data_route route ON route.id=effect.route_id
       LEFT JOIN foundation.datasource_binding binding ON binding.id=route.binding_id
      WHERE effect.id=$1 AND effect.kind='WRITE' AND effect.provider_id IS NULL`,
    [effectId],
  )).rows[0];
  if (!effect) throw new TenantError('NOT_FOUND');
  const tenantId = effect.target_tenant_id;
  await new PgManagementPolicy(query).checkManagement(actor, tenantId, 'module-route:manage');
  const hasRouteIdentity = effect.route_id !== null || effect.route_source_id !== null || effect.route_version !== null;
  if (hasRouteIdentity && (!effect.route_id || !effect.route_source_id
    || !Number.isSafeInteger(effect.route_version) || effect.route_version! < 1
    || effect.authoritative_route_id !== effect.route_id
    || effect.authoritative_tenant_id !== tenantId
    || effect.authoritative_source_id !== effect.route_source_id
    || !Number.isSafeInteger(effect.authoritative_route_version)
    || effect.route_version! > effect.authoritative_route_version!)) {
    throw new TenantError('INVALID_INPUT');
  }
  const route = effect.route_id && effect.route_source_id && effect.route_version !== null
    ? routeSnapshot({ routeId: effect.route_id, sourceId: effect.route_source_id, tenantId, version: effect.route_version })
    : null;
  return {
    tenantId,
    route,
    state: effect.state,
  };
}

function sameRoute(left: CommitEvidenceRoute | null, right: CommitEvidenceRoute | null): boolean {
  if (left === null || right === null) return left === right;
  const leftSnapshot = routeSnapshot(left);
  const rightSnapshot = routeSnapshot(right);
  return leftSnapshot.routeId === rightSnapshot.routeId && leftSnapshot.sourceId === rightSnapshot.sourceId
    && leftSnapshot.tenantId === rightSnapshot.tenantId && leftSnapshot.version === rightSnapshot.version;
}

function routeSnapshot(route: CommitEvidenceRoute): CommitEvidenceRoute {
  return Object.freeze({
    routeId: route.routeId,
    sourceId: route.sourceId,
    tenantId: route.tenantId,
    version: route.version,
  });
}

function isEvidenceUnavailable(error: unknown, seen = new Set<object>()): boolean {
  if (typeof error !== 'object' || error === null || seen.has(error)) return false;
  seen.add(error);
  const code = 'code' in error ? error.code : undefined;
  if (code === 'UNKNOWN_EFFECT' || code === 'DATA_CONNECTION_TIMEOUT' || (typeof code === 'string' && ([
    '08001', '08003', '08006', '08007', '40003', '57014', '57P01', '57P02', '57P03', '57P04',
    'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH',
      'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT'].includes(code)))) return true;
  if (error instanceof AggregateError && [...error.errors].some(item => isEvidenceUnavailable(item, seen))) return true;
  if ('cause' in error && isEvidenceUnavailable(error.cause, seen)) return true;
  // Only known Node socket/DNS operations count; generic diagnostic fields alone are not evidence of network failure.
  return error instanceof Error && !('code' in error)
    && 'syscall' in error && typeof error.syscall === 'string'
    && ['connect', 'getaddrinfo', 'getnameinfo', 'socket', 'read', 'write', 'send', 'recv', 'sendto', 'recvfrom']
      .includes(error.syscall);
}
