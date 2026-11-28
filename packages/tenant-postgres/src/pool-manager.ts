import { TenantError } from '@ts-foundation/tenant-core';
import type { ResolvedRoute } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';

interface PoolEntry {
  readonly route: ResolvedRoute;
  readonly pool: Pool;
  readonly drained: Promise<void>;
  readonly finish: () => void;
  leases: number;
  retired: boolean;
}

export class PgRoutePoolManager {
  private readonly current = new Map<string, PoolEntry>();
  private readonly entries = new Set<PoolEntry>();
  private readonly closeErrors: unknown[] = [];
  private closing?: Promise<void>;

  constructor(private readonly createPool: (route: ResolvedRoute) => Pool) {}

  async withPool<T>(route: ResolvedRoute, work: (pool: Pool) => Promise<T>): Promise<T> {
    if (this.closing) throw new TenantError('INVALID_LEASE');
    let entry = this.current.get(route.routeId);
    if (entry && (entry.route.tenantId !== route.tenantId || entry.route.version > route.version
      || (entry.route.version === route.version && entry.route.sourceId !== route.sourceId))) {
      throw new TenantError('VERSION_CONFLICT');
    }

    if (!entry || entry.route.version !== route.version) {
      const replacement = this.open(route);
      this.current.set(route.routeId, replacement);
      if (entry) this.retire(entry);
      entry = replacement;
    }

    entry.leases++;
    try {
      return await work(entry.pool);
    } finally {
      if (--entry.leases === 0 && entry.retired) {
        this.end(entry);
        await entry.drained;
      }
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const entries = [...this.entries];
    this.closing = Promise.all(entries.map(entry => entry.drained)).then(() => {
      if (this.closeErrors.length > 0) throw new AggregateError(this.closeErrors, 'ROUTE_POOL_CLOSE_FAILED');
    });
    this.current.clear();
    for (const entry of entries) this.retire(entry);
    return this.closing;
  }

  private open(route: ResolvedRoute): PoolEntry {
    const snapshot = Object.freeze({ ...route });
    const pool = this.createPool(snapshot);
    let finish!: () => void;
    const drained = new Promise<void>(resolve => { finish = resolve; });
    const entry = { route: snapshot, pool, drained, finish, leases: 0, retired: false };
    this.entries.add(entry);
    return entry;
  }

  private retire(entry: PoolEntry): void {
    if (entry.retired) return;
    entry.retired = true;
    if (entry.leases === 0) this.end(entry);
  }

  private end(entry: PoolEntry): void {
    void Promise.resolve().then(() => entry.pool.end()).catch(error => {
      this.closeErrors.push(error);
    }).finally(() => {
      this.entries.delete(entry);
      entry.finish();
    });
  }
}
