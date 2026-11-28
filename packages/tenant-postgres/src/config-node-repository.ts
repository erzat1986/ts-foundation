import { isValidConfigValue, MAX_CONFIG_SCOPE_NODES, MAX_CONFIG_SUBTREE_NODES, TenantError } from '@ts-foundation/tenant-core';
import type { ConfigGroupNode, ConfigNode, ConfigNodeQueryRepository, ConfigNodeRepository, ConfigScope, ConfigValue, ConfigValueNode } from '@ts-foundation/tenant-core';
import type { QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';

interface ScopeRow extends QueryResultRow { readonly id: string; readonly scope_type: 'PLATFORM' | 'TENANT'; readonly tenant_id: string | null; readonly version: number; }
interface NodeRow extends QueryResultRow {
  readonly id: string; readonly scope_id: string; readonly scope_type: 'PLATFORM' | 'TENANT'; readonly tenant_id: string | null;
  readonly parent_id: string | null; readonly node_type: 'GROUP' | 'VALUE'; readonly name: string; readonly order_key: string;
  readonly state: 'ACTIVE' | 'INACTIVE' | 'DELETED'; readonly version: number; readonly namespace: string | null;
  readonly config_key: string | null; readonly setting: ConfigValue | null;
  readonly secret_configured: boolean;
}
interface SubtreeRow extends NodeRow {
  readonly query_part: 'ANCESTOR' | 'SUBTREE';
  readonly depth: number;
  readonly boundary_overflow: boolean;
  readonly cycle: boolean;
}
const nodeColumns = 'n.id,n.scope_id,s.scope_type,s.tenant_id,n.parent_id,n.node_type,n.name,n.order_key,n.state,n.version,n.namespace,n.config_key,n.setting,n.secret_configured';

export class PgConfigNodeRepository implements ConfigNodeRepository, ConfigNodeQueryRepository {
  constructor(private readonly query: TransactionQuery) {}

  async lockScope(scope: ConfigScope): Promise<void> {
    const descriptor = toScopeDescriptor(scope);
    if (descriptor.scope_type === 'TENANT') {
      const tenant = await this.query('SELECT id FROM foundation.tenant WHERE id=$1 FOR KEY SHARE', [descriptor.tenant_id]);
      if (tenant.rowCount !== 1) throw new TenantError('NOT_FOUND');
      await this.query('INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES($1,\'TENANT\',$2,1) ON CONFLICT(id) DO NOTHING', [descriptor.id,descriptor.tenant_id]);
    }
    const locked = await this.query<ScopeRow>('SELECT id,scope_type,tenant_id,version FROM foundation.config_scope WHERE id=$1 FOR UPDATE', [descriptor.id]);
    const row = locked.rows[0];
    if (!row) throw new TenantError('NOT_FOUND');
    if (row.scope_type !== descriptor.scope_type || row.tenant_id !== descriptor.tenant_id) throw new TenantError('INVALID_TREE');
  }

  async getScopeVersion(scope: ConfigScope): Promise<number> {
    const descriptor = toScopeDescriptor(scope);
    const result = await this.query<ScopeRow>('SELECT id,scope_type,tenant_id,version FROM foundation.config_scope WHERE id=$1', [descriptor.id]);
    const row = result.rows[0];
    if (!row) throw new TenantError('NOT_FOUND');
    if (row.scope_type !== descriptor.scope_type || row.tenant_id !== descriptor.tenant_id) throw new TenantError('INVALID_TREE');
    return row.version;
  }

  async list(scope: ConfigScope): Promise<readonly ConfigNode[]> {
    const descriptor = toScopeDescriptor(scope);
    const scopeResult = await this.query<ScopeRow>('SELECT id,scope_type,tenant_id,version FROM foundation.config_scope WHERE id=$1', [descriptor.id]);
    const scopeRow = scopeResult.rows[0];
    if (!scopeRow) throw new TenantError('NOT_FOUND');
    if (scopeRow.scope_type !== descriptor.scope_type || scopeRow.tenant_id !== descriptor.tenant_id) throw new TenantError('INVALID_TREE');
    const result = await this.query<NodeRow>(`SELECT ${nodeColumns} FROM foundation.config_node n
      JOIN foundation.config_scope s ON s.id=n.scope_id WHERE n.scope_id=$1 ORDER BY n.order_key,n.id LIMIT $2`, [descriptor.id,MAX_CONFIG_SCOPE_NODES + 1]);
    if (result.rows.length > MAX_CONFIG_SCOPE_NODES) throw new TenantError('TREE_LIMIT_EXCEEDED');
    return result.rows.map(mapNode);
  }

  async listPage(scope: ConfigScope, limit: number, afterId: string | null): Promise<readonly ConfigNode[]> {
    const descriptor = toScopeDescriptor(scope);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101 || afterId !== null && (typeof afterId !== 'string' || !afterId || afterId.trim() !== afterId)) {
      throw new TenantError('INVALID_INPUT');
    }
    const scopeResult = await this.query<ScopeRow>('SELECT id,scope_type,tenant_id,version FROM foundation.config_scope WHERE id=$1', [descriptor.id]);
    const scopeRow = scopeResult.rows[0];
    if (!scopeRow) return [];
    if (scopeRow.scope_type !== descriptor.scope_type || scopeRow.tenant_id !== descriptor.tenant_id) throw new TenantError('INVALID_TREE');
    const result = await this.query<NodeRow>(`SELECT ${nodeColumns} FROM foundation.config_node n
      JOIN foundation.config_scope s ON s.id=n.scope_id
      WHERE n.scope_id=$1 AND ($2::text IS NULL OR n.id>$2)
      ORDER BY n.id LIMIT $3`, [descriptor.id,afterId,limit]);
    return result.rows.map(mapNode);
  }

  async listSubtree(scope: ConfigScope, groupId: string, maxNodes: number): Promise<readonly ConfigNode[]> {
    const descriptor = toScopeDescriptor(scope);
    if (typeof groupId !== 'string' || groupId.length === 0 || groupId.trim() !== groupId ||
        !Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > MAX_CONFIG_SUBTREE_NODES) throw new TenantError('INVALID_INPUT');
    const scopeResult = await this.query<ScopeRow>('SELECT id,scope_type,tenant_id,version FROM foundation.config_scope WHERE id=$1', [descriptor.id]);
    const scopeRow = scopeResult.rows[0];
    if (!scopeRow) throw new TenantError('NOT_FOUND');
    if (scopeRow.scope_type !== descriptor.scope_type || scopeRow.tenant_id !== descriptor.tenant_id) throw new TenantError('INVALID_TREE');
    const result = await this.query<SubtreeRow>(`WITH RECURSIVE subtree AS (
        SELECT n.id,n.scope_id,n.parent_id,n.node_type,n.name,n.order_key,n.state,n.version,n.namespace,n.config_key,n.setting,n.secret_configured,0::integer AS depth,ARRAY[n.id]::text[] AS path,false AS cycle
        FROM foundation.config_node n WHERE n.scope_id=$2 AND n.id=$1 AND n.node_type='GROUP'
        UNION ALL
        SELECT child.id,child.scope_id,child.parent_id,child.node_type,child.name,child.order_key,child.state,child.version,child.namespace,child.config_key,child.setting,child.secret_configured,parent.depth+1,parent.path||child.id,child.id=ANY(parent.path)
        FROM subtree parent JOIN foundation.config_node child ON child.scope_id=$2 AND child.parent_id=parent.id
        WHERE parent.depth < $4 AND NOT parent.cycle
      ), ancestors AS (
        SELECT p.id,p.scope_id,p.parent_id,p.node_type,p.name,p.order_key,p.state,p.version,p.namespace,p.config_key,p.setting,p.secret_configured,1::integer AS depth,ARRAY[p.id]::text[] AS path,false AS cycle
        FROM foundation.config_node selected JOIN foundation.config_node p ON p.scope_id=$2 AND p.id=selected.parent_id
        WHERE selected.scope_id=$2 AND selected.id=$1
        UNION ALL
        SELECT p.id,p.scope_id,p.parent_id,p.node_type,p.name,p.order_key,p.state,p.version,p.namespace,p.config_key,p.setting,p.secret_configured,child.depth+1,child.path||p.id,p.id=ANY(child.path)
        FROM ancestors child JOIN foundation.config_node p ON p.scope_id=$2 AND p.id=child.parent_id
        WHERE child.depth < $4 AND NOT child.cycle
      ), subtree_limited AS (
        -- 超限时无论取到哪 maxNodes+1 行都会抛 TREE_LIMIT_EXCEEDED；不在递归结果上排序，避免先物化整棵树。
        SELECT *, 'SUBTREE'::text AS query_part FROM subtree LIMIT $3
      ), ancestors_limited AS (
        SELECT *, 'ANCESTOR'::text AS query_part FROM ancestors LIMIT $3
      )
      SELECT n.id,n.scope_id,s.scope_type,s.tenant_id,n.parent_id,n.node_type,n.name,n.order_key,n.state,n.version,n.namespace,n.config_key,n.setting,n.secret_configured,
        n.query_part,n.depth,n.cycle,
        CASE WHEN n.query_part='SUBTREE' THEN EXISTS (
          SELECT 1 FROM foundation.config_node child WHERE child.scope_id=$2 AND child.parent_id=n.id
        ) AND n.depth >= $4 ELSE n.parent_id IS NOT NULL AND n.depth >= $4 END AS boundary_overflow
      FROM (SELECT * FROM subtree_limited UNION ALL SELECT * FROM ancestors_limited) n
      JOIN foundation.config_scope s ON s.id=n.scope_id
      ORDER BY n.query_part,n.depth,n.id`, [groupId,descriptor.id,maxNodes + 1,maxNodes]);
    const subtreeRows = result.rows.filter(row => row.query_part === 'SUBTREE');
    const ancestorRows = result.rows.filter(row => row.query_part === 'ANCESTOR');
    if (result.rows.some(row => row.cycle)) throw new TenantError('INVALID_TREE');
    if (subtreeRows.length > maxNodes || ancestorRows.length > maxNodes || result.rows.some(row => row.boundary_overflow)) {
      throw new TenantError('TREE_LIMIT_EXCEEDED');
    }
    return [...ancestorRows,...subtreeRows].map(mapNode);
  }

  async insert(node: ConfigNode, expectedScopeVersion: number): Promise<number> {
    const descriptor = toScopeDescriptor(node.scope);
    if (node.version !== 1) throw new TenantError('VERSION_CONFLICT');
    if (node.type === 'VALUE' && !isValidConfigValue(node.setting)) throw new TenantError('INVALID_INPUT');
    await this.lockScopeVersion(descriptor.id, expectedScopeVersion);
    await this.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`, [node.id,descriptor.id,node.parentId,node.type,node.name,node.orderKey,node.state,node.version,
      node.type === 'VALUE' ? node.namespace : null,node.type === 'VALUE' ? node.key : null,node.type === 'VALUE' ? JSON.stringify(node.setting) : null]);
    return this.currentScopeVersion(descriptor.id);
  }

  async updateValue(scope: ConfigScope, id: string, setting: ConfigValue | null, expectedNodeVersion: number, expectedScopeVersion: number): Promise<{ readonly node: ConfigValueNode | null; readonly scopeVersion: number }> {
    const descriptor = toScopeDescriptor(scope);
    if (setting !== null && !isValidConfigValue(setting)) throw new TenantError('INVALID_INPUT');
    await this.lockScopeVersion(descriptor.id, expectedScopeVersion);
    if (setting === null) {
      const deleted = await this.query('DELETE FROM foundation.config_node WHERE id=$1 AND scope_id=$2 AND node_type=\'VALUE\' AND state=\'ACTIVE\' AND version=$3', [id,descriptor.id,expectedNodeVersion]);
      if (deleted.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      return { node: null, scopeVersion: await this.currentScopeVersion(descriptor.id) };
    }
    const updated = await this.query<NodeRow>(`UPDATE foundation.config_node n SET setting=$1::jsonb,version=$2
      FROM foundation.config_scope s WHERE n.id=$3 AND n.scope_id=$4 AND n.node_type='VALUE' AND n.state='ACTIVE' AND n.version=$5 AND s.id=n.scope_id
      RETURNING ${nodeColumns}`, [JSON.stringify(setting),expectedNodeVersion + 1,id,descriptor.id,expectedNodeVersion]);
    if (updated.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    const node = mapNode(updated.rows[0]!);
    if (node.type !== 'VALUE') throw new TenantError('INVALID_TREE');
    return { node, scopeVersion: await this.currentScopeVersion(descriptor.id) };
  }

  async updateNode(scope: ConfigScope, id: string, change: { readonly parentId?: string | null; readonly name?: string; readonly orderKey?: string; readonly namespace?: string; readonly key?: string; readonly setting?: ConfigValue },
    expectedNodeVersion: number, expectedScopeVersion: number): Promise<{ readonly node: ConfigNode; readonly scopeVersion: number }> {
    const descriptor = toScopeDescriptor(scope);
    if (change.setting !== undefined && !isValidConfigValue(change.setting)) throw new TenantError('INVALID_INPUT');
    await this.lockScopeVersion(descriptor.id, expectedScopeVersion);
    const updated = await this.query<NodeRow>(`UPDATE foundation.config_node n SET
      parent_id=CASE WHEN $1 THEN $2 ELSE n.parent_id END,
      name=CASE WHEN $3 THEN $4 ELSE n.name END,
      order_key=CASE WHEN $5 THEN $6 ELSE n.order_key END,
      namespace=CASE WHEN $7 THEN $8 ELSE n.namespace END,
      config_key=CASE WHEN $9 THEN $10 ELSE n.config_key END,
      setting=CASE WHEN $11 THEN $12::jsonb ELSE n.setting END,
      version=$13+1
      FROM foundation.config_scope s WHERE n.id=$14 AND n.scope_id=$15 AND n.state=\'ACTIVE\'
        AND n.version=$13 AND s.id=n.scope_id
      RETURNING ${nodeColumns}`,
    [change.parentId !== undefined,change.parentId ?? null,change.name !== undefined,change.name ?? null,
      change.orderKey !== undefined,change.orderKey ?? null,change.namespace !== undefined,change.namespace ?? null,
      change.key !== undefined,change.key ?? null,change.setting !== undefined,change.setting === undefined ? null : JSON.stringify(change.setting),
      expectedNodeVersion,id,descriptor.id]);
    if (updated.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    return { node: mapNode(updated.rows[0]!), scopeVersion: await this.currentScopeVersion(descriptor.id) };
  }

  async updateGroup(scope: ConfigScope, id: string, change: { readonly name?: string; readonly orderKey?: string; readonly state?: 'ACTIVE' | 'INACTIVE' | 'DELETED' }, expectedNodeVersion: number, expectedScopeVersion: number): Promise<{ readonly node: ConfigGroupNode; readonly scopeVersion: number }> {
    const descriptor = toScopeDescriptor(scope);
    await this.lockScopeVersion(descriptor.id, expectedScopeVersion);
    const updated = await this.query<NodeRow>(`UPDATE foundation.config_node n SET
      name=COALESCE($1,n.name),order_key=COALESCE($2,n.order_key),state=COALESCE($3,n.state),version=$4
      FROM foundation.config_scope s WHERE n.id=$5 AND n.scope_id=$6 AND n.node_type='GROUP' AND n.version=$7 AND n.state='ACTIVE' AND s.id=n.scope_id
      RETURNING ${nodeColumns}`,
    [change.name ?? null,change.orderKey ?? null,change.state ?? null,expectedNodeVersion + 1,id,descriptor.id,expectedNodeVersion]);
    if (updated.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    const node = mapNode(updated.rows[0]!);
    if (node.type !== 'GROUP') throw new TenantError('INVALID_TREE');
    return { node, scopeVersion: await this.currentScopeVersion(descriptor.id) };
  }

  private async lockScopeVersion(scopeId: string, expectedVersion: number): Promise<void> {
    const result = await this.query<ScopeRow>('SELECT id,scope_type,tenant_id,version FROM foundation.config_scope WHERE id=$1 AND version=$2 FOR UPDATE', [scopeId,expectedVersion]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }

  private async currentScopeVersion(scopeId: string): Promise<number> {
    const result = await this.query<ScopeRow>('SELECT id,scope_type,tenant_id,version FROM foundation.config_scope WHERE id=$1', [scopeId]);
    if (!result.rows[0]) throw new TenantError('INVALID_TREE');
    return result.rows[0].version;
  }
}

function toScopeDescriptor(scope: ConfigScope): { readonly id: string; readonly scope_type: 'PLATFORM' | 'TENANT'; readonly tenant_id: string | null } {
  if (scope && typeof scope === 'object' && !Array.isArray(scope)) {
    try {
      const keys = Reflect.ownKeys(scope);
      const type = Object.getOwnPropertyDescriptor(scope, 'type')?.value;
      if (keys.length === 1 && type === 'PLATFORM') return { id: 'PLATFORM', scope_type: 'PLATFORM', tenant_id: null };
      const tenantId: unknown = Object.getOwnPropertyDescriptor(scope, 'tenantId')?.value;
      if (keys.length === 2 && type === 'TENANT' && typeof tenantId === 'string' && tenantId.length > 0 && tenantId.trim() === tenantId) {
        return { id: `TENANT:${tenantId}`, scope_type: 'TENANT', tenant_id: tenantId };
      }
    } catch { throw new TenantError('INVALID_INPUT'); }
  }
  throw new TenantError('INVALID_INPUT');
}
function mapNode(row: NodeRow): ConfigNode {
  const scope: ConfigScope = row.scope_type === 'PLATFORM' ? { type: 'PLATFORM' } : { type: 'TENANT', tenantId: row.tenant_id! };
  const base = { id: row.id, parentId: row.parent_id, scope, name: row.name, orderKey: row.order_key, state: row.state, version: row.version };
  if (row.node_type === 'GROUP') return { ...base, type: 'GROUP' };
  if (row.namespace === null || row.config_key === null) throw new TenantError('INVALID_TREE');
  if (row.secret_configured) {
    const setting = decodeSecretPlaceholder(row.setting);
    return { ...base, type: 'VALUE', namespace: row.namespace, key: row.config_key, setting, secretConfigured: true };
  }
  const setting = decodeConfigValue(row.setting);
  return { ...base, type: 'VALUE', namespace: row.namespace, key: row.config_key, setting };
}
function decodeSecretPlaceholder(value: unknown): { readonly mode: 'SET'; readonly value: null } {
  let decoded = value;
  if (typeof decoded === 'string') {
    try { decoded = JSON.parse(decoded) as unknown; }
    catch { throw new TenantError('INVALID_TREE'); }
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new TenantError('INVALID_TREE');
  const record = decoded as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || record['mode'] !== 'SET' || record['value'] !== null) throw new TenantError('INVALID_TREE');
  return { mode: 'SET', value: null };
}
function decodeConfigValue(value: unknown): ConfigValue {
  let decoded = value;
  if (typeof decoded === 'string') {
    try { decoded = JSON.parse(decoded) as unknown; }
    catch { throw new TenantError('INVALID_TREE'); }
  }
  if (!isValidConfigValue(decoded)) throw new TenantError('INVALID_TREE');
  return decoded;
}
