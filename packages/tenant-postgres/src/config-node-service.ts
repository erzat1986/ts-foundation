import { createHash, randomUUID } from 'node:crypto';
import type { ConfigCandidate, ConfigNode, ConfigNodeAuthorization, Clock, ConfigValue, ResolvedConfig, ResolvedConfigPage, TenantContext } from '@ts-foundation/tenant-core';
import { ConfigNodeService, isValidConfigValue, TenantError, resolveConfigValue } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import type { QueryResultRow } from 'pg';
import { PgUnitOfWork } from './uow.js';
import { PgConfigNodeUnitOfWork } from './config-node-unit-of-work.js';

export interface PgConfigNodeServiceOptions {
  readonly authorization: ConfigNodeAuthorization;
  readonly clock: Clock;
  readonly lockTimeoutMs?: number;
  readonly maxResolutionCacheEntries?: number;
}

/** Postgres固定facade：外部传入授权策略，不开放可替换SQL callback。 */
export class PgConfigNodeService extends ConfigNodeService {
  private readonly resolutionCache = new Map<string, ResolvedConfig | null>();
  constructor(pool: Pool, options: PgConfigNodeServiceOptions) {
    if (!pool || typeof pool.connect !== 'function' || !options || !options.authorization ||
        typeof options.authorization.checkManagement !== 'function' || typeof options.authorization.checkPlatform !== 'function' ||
        !options.clock || typeof options.clock.now !== 'function') throw new TenantError('INVALID_INPUT');
    const maxEntries = options.maxResolutionCacheEntries ?? 512;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 4096) throw new TenantError('INVALID_INPUT');
    const nodeUow = new PgConfigNodeUnitOfWork(new PgUnitOfWork(pool, undefined, options.lockTimeoutMs));
    super(nodeUow, options.authorization, randomUUID, options.clock);
    this.nodeUow = nodeUow;
    this.pool = pool;
    this.configAuthorization = options.authorization;
    this.maxResolutionCacheEntries = maxEntries;
  }

  private readonly nodeUow: PgConfigNodeUnitOfWork;
  private readonly pool: Pool;
  private readonly configAuthorization: ConfigNodeAuthorization;
  private readonly maxResolutionCacheEntries: number;

  async getTenantScopeVersion(actor: TenantContext, tenantId: string): Promise<number> {
    if (!actor || !validText(actor.subjectId) || !validText(tenantId)) throw new TenantError('INVALID_INPUT');
    await this.configAuthorization.checkManagement(actor,tenantId,'config:manage');
    const scope = { type:'TENANT' as const,tenantId };
    return this.nodeUow.transaction(async tx => {
      await tx.configNodes.lockScope(scope);
      return tx.configNodes.getScopeVersion(scope);
    });
  }

  async getTenantConfigNodeForManagement(actor: TenantContext, tenantId: string, nodeId: string): Promise<{ readonly node: ConfigNode; readonly scopeVersion: number }> {
    if (!actor || !validText(actor.subjectId) || !validText(tenantId) || !validText(nodeId)) throw new TenantError('INVALID_INPUT');
    await this.configAuthorization.checkManagement(actor, tenantId, 'config:manage');
    const scope = { type: 'TENANT' as const, tenantId };
    return this.nodeUow.transaction(async tx => {
      await tx.configNodes.lockScope(scope);
      const scopeVersion = await tx.configNodes.getScopeVersion(scope);
      const node = (await tx.configNodes.list(scope)).find(candidate => candidate.id === nodeId && candidate.state === 'ACTIVE');
      if (!node) throw new TenantError('NOT_FOUND');
      return { node, scopeVersion };
    });
  }

  async resolveConfig(actor: TenantContext, targetTenantId: string, namespace: string, key: string): Promise<ResolvedConfig | null> {
    if (!actor || !validText(actor.subjectId) || !validText(targetTenantId) || !validText(namespace) || !validText(key)) throw new TenantError('INVALID_INPUT');
    await this.configAuthorization.checkManagement(actor, targetTenantId, 'config:read');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const lineageResult = await client.query<LineageRow>(`SELECT t.id,t.parent_id,c.depth FROM foundation.tenant_closure c
        JOIN foundation.tenant t ON t.id=c.ancestor_id WHERE c.descendant_id=$1 ORDER BY c.depth,t.id`, [targetTenantId]);
      const lineageRows = lineageResult.rows;
      if (!lineageRows.length || lineageRows[0]!.id !== targetTenantId) throw new TenantError('NOT_FOUND');
      const tenantLineage = lineageRows.map(row => row.id);
      if (lineageRows.some((row,index) => row.depth !== index || row.parent_id !== (lineageRows[index + 1]?.id ?? null)) || new Set(tenantLineage).size !== tenantLineage.length) {
        throw new TenantError('INVALID_TREE');
      }
      const treeResult = await client.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton');
      const treeVersion = treeResult.rows[0]?.version;
      if (!Number.isSafeInteger(treeVersion) || treeVersion! < 1) throw new TenantError('INVALID_TREE');
      const scopeIds = ['PLATFORM', ...tenantLineage.map(id => `TENANT:${id}`)];
      const versionResult = await client.query<ConfigScopeVersionRow>('SELECT id,version FROM foundation.config_scope WHERE id=ANY($1::text[])', [scopeIds]);
      const versions = new Map(versionResult.rows.map(row => [row.id,row.version]));
      if (!versions.has('PLATFORM') || versionResult.rows.some(row => !Number.isSafeInteger(row.version) || row.version < 1)) throw new TenantError('INVALID_TREE');
      const versionVector = scopeIds.map(id => [id, versions.has(id) ? versions.get(id)! : null]);
      const cacheKey = JSON.stringify([targetTenantId,namespace,key,treeVersion,tenantLineage,versionVector]);
      if (this.resolutionCache.has(cacheKey)) {
        const cached = this.resolutionCache.get(cacheKey)!;
        this.touchCache(cacheKey, cached);
        await client.query('COMMIT');
        return cloneResolved(cached);
      }

      const values = await client.query<ResolvedNodeRow>(`WITH RECURSIVE value_nodes AS (
          SELECT n.id,n.scope_id,s.tenant_id,n.parent_id,n.namespace,n.config_key,
            CASE WHEN n.secret_configured THEN NULL ELSE n.setting END AS setting,n.version,n.secret_configured
          FROM foundation.config_node n JOIN foundation.config_scope s ON s.id=n.scope_id
          WHERE n.scope_id=ANY($1::text[]) AND n.node_type='VALUE' AND n.state='ACTIVE' AND n.namespace=$2 AND n.config_key=$3
        ), parent_chain AS (
          SELECT v.id AS candidate_id,p.id,p.parent_id,p.node_type,p.state,ARRAY[v.id,p.id]::text[] AS path,false AS cycle
          FROM value_nodes v JOIN foundation.config_node p ON p.scope_id=v.scope_id AND p.id=v.parent_id
          UNION ALL
          SELECT chain.candidate_id,p.id,p.parent_id,p.node_type,p.state,chain.path||p.id,p.id=ANY(chain.path)
          FROM parent_chain chain JOIN value_nodes v ON v.id=chain.candidate_id
          JOIN foundation.config_node p ON p.scope_id=v.scope_id AND p.id=chain.parent_id WHERE NOT chain.cycle
        )
        SELECT v.id,v.tenant_id,v.namespace,v.config_key,v.setting,v.version,v.secret_configured FROM value_nodes v
        WHERE NOT EXISTS (SELECT 1 FROM parent_chain p WHERE p.candidate_id=v.id AND (p.node_type<>'GROUP' OR p.state<>'ACTIVE' OR p.cycle))`, [scopeIds,namespace,key]);
    const resolved = resolveConfigValue({ targetTenantId, tenantLineage, namespace, key, candidates: values.rows.map(row => ({
        originNodeId: row.id, namespace: row.namespace, key: row.config_key,
        ...(row.secret_configured ? { secretConfigured: true } : { setting: normalizeSetting(row.setting) }),
        sourceTenantId: row.tenant_id, version: row.version,
      })) });
      await client.query('COMMIT');
      this.touchCache(cacheKey, resolved);
      return cloneResolved(resolved);
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* 保留原始查询错误。 */ }
      throw error;
    } finally { client.release(); }
  }

  /** Resolves a bounded tenant config page from one repeatable-read snapshot. */
  async listEffectivePage(actor: TenantContext, targetTenantId: string, limit = 20, cursor?: string): Promise<ResolvedConfigPage> {
    if (!actor || !validText(actor.subjectId) || !validText(targetTenantId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 1024 || cursor.trim() !== cursor)) throw new TenantError('INVALID_INPUT');
    await this.configAuthorization.checkManagement(actor, targetTenantId, 'config:read');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const lineageResult = await client.query<LineageRow>(`SELECT t.id,t.parent_id,c.depth FROM foundation.tenant_closure c
        JOIN foundation.tenant t ON t.id=c.ancestor_id WHERE c.descendant_id=$1 ORDER BY c.depth,t.id`, [targetTenantId]);
      const tenantLineage = lineageResult.rows.map(row => row.id);
      if (!tenantLineage.length || tenantLineage[0] !== targetTenantId) throw new TenantError('NOT_FOUND');
      if (lineageResult.rows.some((row,index) => row.depth !== index || row.parent_id !== (tenantLineage[index + 1] ?? null)) || new Set(tenantLineage).size !== tenantLineage.length) {
        throw new TenantError('INVALID_TREE');
      }

      const treeResult = await client.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton');
      const treeVersion = treeResult.rows[0]?.version;
      if (!Number.isSafeInteger(treeVersion) || treeVersion! < 1) throw new TenantError('INVALID_TREE');
      const scopeIds = ['PLATFORM', ...tenantLineage.map(id => `TENANT:${id}`)];
      const versionResult = await client.query<ConfigScopeVersionRow>('SELECT id,version FROM foundation.config_scope WHERE id=ANY($1::text[])', [scopeIds]);
      const versions = new Map(versionResult.rows.map(row => [row.id,row.version]));
      if (!versions.has('PLATFORM') || versionResult.rows.some(row => !Number.isSafeInteger(row.version) || row.version < 1)) throw new TenantError('INVALID_TREE');
      const versionVector = scopeIds.map(id => [id, versions.get(id) ?? null]);
      const generation = createHash('sha256').update(JSON.stringify([treeVersion,tenantLineage,versionVector]),'utf8').digest('base64url');
      const afterId = cursor === undefined ? null : decodeEffectiveConfigCursor(cursor, targetTenantId, generation);
      const after = afterId ? (await client.query<ConfigKeyRow>(`SELECT namespace,config_key FROM foundation.config_node
        WHERE id=$1 AND scope_id=ANY($2::text[]) AND node_type='VALUE' AND state='ACTIVE'`, [afterId,scopeIds])).rows[0] : null;
      if (afterId && !after) throw new TenantError('INVALID_INPUT');
      const keyResult = await client.query<ConfigKeyRow>(`WITH RECURSIVE value_nodes AS (
          SELECT n.id,n.scope_id,n.parent_id,n.namespace,n.config_key,n.state
          FROM foundation.config_node n WHERE n.scope_id=ANY($1::text[]) AND n.node_type='VALUE' AND n.state='ACTIVE'
        ), parent_chain AS (
          SELECT v.id AS candidate_id,p.id,p.parent_id,p.node_type,p.state,ARRAY[v.id,p.id]::text[] AS path,false AS cycle
          FROM value_nodes v JOIN foundation.config_node p ON p.scope_id=v.scope_id AND p.id=v.parent_id
          UNION ALL
          SELECT chain.candidate_id,p.id,p.parent_id,p.node_type,p.state,chain.path||p.id,p.id=ANY(chain.path)
          FROM parent_chain chain JOIN value_nodes v ON v.id=chain.candidate_id
          JOIN foundation.config_node p ON p.scope_id=v.scope_id AND p.id=chain.parent_id WHERE NOT chain.cycle
        )
        SELECT DISTINCT v.namespace COLLATE "C" AS namespace,v.config_key COLLATE "C" AS config_key FROM value_nodes v
        WHERE NOT EXISTS (SELECT 1 FROM parent_chain p WHERE p.candidate_id=v.id AND (p.node_type<>'GROUP' OR p.state<>'ACTIVE' OR p.cycle))
          AND ($2::text IS NULL OR (v.namespace COLLATE "C",v.config_key COLLATE "C")>($2::text COLLATE "C",$3::text COLLATE "C"))
        ORDER BY v.namespace COLLATE "C",v.config_key COLLATE "C" LIMIT $4`, [scopeIds,after?.namespace ?? null,after?.config_key ?? null,limit + 1]);
      const keys = keyResult.rows.slice(0,limit);
      const rows = keys.length ? (await client.query<ResolvedNodeRow>(`WITH RECURSIVE value_nodes AS (
          SELECT n.id,n.scope_id,s.tenant_id,n.parent_id,n.namespace,n.config_key,
            CASE WHEN n.secret_configured THEN NULL ELSE n.setting END AS setting,n.version,n.secret_configured
          FROM foundation.config_node n JOIN foundation.config_scope s ON s.id=n.scope_id
          WHERE n.scope_id=ANY($1::text[]) AND n.node_type='VALUE' AND n.state='ACTIVE'
        ), parent_chain AS (
          SELECT v.id AS candidate_id,p.id,p.parent_id,p.node_type,p.state,ARRAY[v.id,p.id]::text[] AS path,false AS cycle
          FROM value_nodes v JOIN foundation.config_node p ON p.scope_id=v.scope_id AND p.id=v.parent_id
          UNION ALL
          SELECT chain.candidate_id,p.id,p.parent_id,p.node_type,p.state,chain.path||p.id,p.id=ANY(chain.path)
          FROM parent_chain chain JOIN value_nodes v ON v.id=chain.candidate_id
          JOIN foundation.config_node p ON p.scope_id=v.scope_id AND p.id=chain.parent_id WHERE NOT chain.cycle
        )
        SELECT v.id,v.tenant_id,v.namespace,v.config_key,v.setting,v.version,v.secret_configured FROM value_nodes v
        JOIN unnest($2::text[],$3::text[]) AS requested(namespace,config_key)
          ON requested.namespace=v.namespace AND requested.config_key=v.config_key
        WHERE NOT EXISTS (SELECT 1 FROM parent_chain p WHERE p.candidate_id=v.id AND (p.node_type<>'GROUP' OR p.state<>'ACTIVE' OR p.cycle))`,
        [scopeIds,keys.map(row => row.namespace),keys.map(row => row.config_key)])).rows : [];
      const candidates = new Map<string,ConfigCandidate[]>();
      for (const row of rows) {
        const key = JSON.stringify([row.namespace,row.config_key]);
        const group = candidates.get(key) ?? [];
        group.push({ originNodeId:row.id,namespace:row.namespace,key:row.config_key,sourceTenantId:row.tenant_id,version:row.version,
          ...(row.secret_configured ? { secretConfigured:true } : { setting:normalizeSetting(row.setting) }) });
        candidates.set(key,group);
      }
      const items: ResolvedConfig[] = [];
      for (const row of keys) {
        const key = JSON.stringify([row.namespace,row.config_key]);
        const resolved = resolveConfigValue({ targetTenantId,tenantLineage,namespace:row.namespace,key:row.config_key,candidates:candidates.get(key) ?? [] });
        // Key 与候选查询必须一致；快照内缺候选表示树/索引不变量已损坏，不能静默缩短分页。
        if (!resolved) throw new TenantError('INVALID_TREE');
        items.push(resolved);
      }
      const last = items.at(-1);
      if (keyResult.rows.length > limit && !last) throw new TenantError('INVALID_TREE');
      const nextCursor = keyResult.rows.length > limit && last
        ? encodeEffectiveConfigCursor(targetTenantId,generation,last.originNodeId) : null;
      await client.query('COMMIT');
      return Object.freeze({ items:Object.freeze(items),nextCursor });
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* 保留原始查询错误。 */ }
      throw error;
    } finally { client.release(); }
  }

  private touchCache(key: string, value: ResolvedConfig | null): void {
    this.resolutionCache.delete(key);
    this.resolutionCache.set(key, cloneResolved(value));
    if (this.resolutionCache.size > this.maxResolutionCacheEntries) this.resolutionCache.delete(this.resolutionCache.keys().next().value!);
  }
}

interface LineageRow extends QueryResultRow { readonly id: string; readonly parent_id: string | null; readonly depth: number; }
interface ConfigScopeVersionRow extends QueryResultRow { readonly id: string; readonly version: number; }
interface ResolvedNodeRow extends QueryResultRow { readonly id: string; readonly tenant_id: string | null; readonly namespace: string; readonly config_key: string; readonly setting: ConfigValue | null; readonly secret_configured: boolean; readonly version: number; }
interface ConfigKeyRow extends QueryResultRow { readonly namespace: string; readonly config_key: string; }
interface EffectiveConfigCursor { readonly version:1; readonly tenantId:string; readonly generation:string; readonly afterId:string; }
function validText(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.trim() === value; }
function normalizeSetting(setting: unknown): ConfigValue {
  let decoded = setting;
  if (typeof decoded === 'string') {
    try { decoded = JSON.parse(decoded) as unknown; }
    catch { throw new TenantError('INVALID_TREE'); }
  }
  if (!isValidConfigValue(decoded)) throw new TenantError('INVALID_TREE');
  return decoded;
}
function cloneResolved(value: ResolvedConfig | null): ResolvedConfig | null { return value === null ? null : JSON.parse(JSON.stringify(value)) as ResolvedConfig; }
function encodeEffectiveConfigCursor(tenantId:string,generation:string,afterId:string):string {
  return Buffer.from(JSON.stringify({version:1,tenantId,generation,afterId} satisfies EffectiveConfigCursor),'utf8').toString('base64url');
}
function decodeEffectiveConfigCursor(cursor:string,tenantId:string,generation:string):string {
  try {
    if (Buffer.from(cursor,'base64url').toString('base64url') !== cursor) throw new Error();
    const decoded:unknown=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error();
    const value=decoded as Record<string,unknown>;
    if (Object.keys(value).length !== 4 || value.version !== 1 || value.tenantId !== tenantId ||
        !validText(value.afterId) || !validText(value.generation)) throw new Error();
    if (value.generation !== generation) throw new TenantError('VERSION_CONFLICT');
    return value.afterId;
  } catch (error) {
    if (error instanceof TenantError) throw error;
    throw new TenantError('INVALID_INPUT');
  }
}
