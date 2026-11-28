import { MAX_REGISTRY_NODES, TenantError } from '@ts-foundation/tenant-core';
import type { RegistryCategory, RegistryNode, PoolPolicy } from '@ts-foundation/tenant-core';
import type { QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';

interface TreeRow extends QueryResultRow { readonly version: number | string; }
interface NodeRow extends QueryResultRow {
  readonly category: RegistryCategory; readonly id: string; readonly parent_id: string | null; readonly node_type: 'GROUP' | 'SOURCE' | null;
  readonly name: string; readonly order_key: string; readonly state: 'ACTIVE' | 'INACTIVE' | 'DELETED'; readonly version: number | string;
  readonly code: string | null; readonly service_name: string | null; readonly client_type: string | null; readonly res_type: string | null;
  readonly page_path: string | null; readonly icon: string | null; readonly glyph: string | null; readonly adapter_type: string | null;
  readonly pool_policy: PoolPolicy | null; readonly secret_configured: boolean | null; readonly description: string | null;
}
const columns = 'category,id,parent_id,node_type,name,order_key,state,version,code,service_name,client_type,res_type,page_path,icon,glyph,adapter_type,pool_policy,secret_configured,description';

export class PgRegistryRepository {
  constructor(private readonly query: TransactionQuery) {}

  async lock(category: RegistryCategory): Promise<void> { await this.query('SELECT category FROM foundation.registry_tree WHERE category=$1 FOR UPDATE', [validCategory(category)]); }
  async getTreeVersion(category: RegistryCategory): Promise<number> {
    const result = await this.query<TreeRow>('SELECT version FROM foundation.registry_tree WHERE category=$1', [validCategory(category)]);
    const raw = result.rows[0]?.version;
    const version = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (!Number.isSafeInteger(version) || Number(version) < 1) throw new TenantError('NOT_FOUND');
    return Number(version);
  }
  async list(category: RegistryCategory): Promise<readonly RegistryNode[]> {
    const result = await this.query<NodeRow>(`SELECT ${columns} FROM foundation.registry_node WHERE category=$1 ORDER BY order_key,id LIMIT $2`, [validCategory(category), MAX_REGISTRY_NODES + 1]);
    if (result.rows.length > MAX_REGISTRY_NODES) throw new TenantError('TREE_LIMIT_EXCEEDED');
    return result.rows.map(mapRow);
  }
  async listPage(category: RegistryCategory, limit: number, afterId: string | null): Promise<readonly RegistryNode[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101 || afterId !== null && !validId(afterId)) throw new TenantError('INVALID_INPUT');
    const result = afterId === null
      ? await this.query<NodeRow>(`SELECT ${columns} FROM foundation.registry_node WHERE category=$1 ORDER BY id LIMIT $2`, [validCategory(category),limit])
      : await this.query<NodeRow>(`SELECT ${columns} FROM foundation.registry_node WHERE category=$1 AND id>$2 ORDER BY id LIMIT $3`, [validCategory(category),afterId,limit]);
    return result.rows.map(mapRow);
  }

  async listDatasourceSourcePage(limit: number, afterId: string | null): Promise<readonly RegistryNode[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101 || afterId !== null && !validId(afterId)) throw new TenantError('INVALID_INPUT');
    const result = await this.query<NodeRow>(`SELECT ${columns} FROM foundation.registry_node
      WHERE category='DATASOURCE' AND node_type='SOURCE' AND ($1::text IS NULL OR id>$1)
      ORDER BY id LIMIT $2`, [afterId,limit]);
    return result.rows.map(mapRow);
  }
  async getReferenceCount(category: RegistryCategory, id: string): Promise<number> {
    const result = await this.query<{ count: number } & QueryResultRow>('SELECT count(*)::int AS count FROM foundation.registry_reference WHERE category=$1 AND node_id=$2', [validCategory(category), validId(id)]);
    return result.rows[0]!.count;
  }
  async insert(node: RegistryNode, expectedTreeVersion: number): Promise<number> {
    if (node.version !== 1) throw new TenantError('INVALID_INPUT');
    const next = await this.advance(node.category, expectedTreeVersion);
    const values = nodeValues(node);
    await this.query(`INSERT INTO foundation.registry_node(category,id,parent_id,node_type,name,order_key,state,version,code,service_name,client_type,res_type,page_path,icon,glyph,adapter_type,pool_policy,secret_configured,description)
      VALUES(${Array.from({ length: 19 }, (_, index) => `$${index + 1}`).join(',')})`, values);
    return next;
  }
  async updateVersioned(node: RegistryNode, expectedNodeVersion: number, expectedTreeVersion: number): Promise<number> {
    if (!Number.isSafeInteger(expectedNodeVersion) || expectedNodeVersion < 1
      || node.version !== expectedNodeVersion && node.version !== expectedNodeVersion + 1) throw new TenantError('VERSION_CONFLICT');
    const next = await this.advance(node.category, expectedTreeVersion);
    const values = nodeValues(node);
    const result = await this.query(`UPDATE foundation.registry_node SET parent_id=$3,node_type=$4,name=$5,order_key=$6,state=$7,version=$8,code=$9,service_name=$10,client_type=$11,res_type=$12,page_path=$13,icon=$14,glyph=$15,adapter_type=$16,pool_policy=$17::jsonb,secret_configured=$18,description=$19
      WHERE category=$1 AND id=$2 AND version=$20`, [...values, expectedNodeVersion]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
    return next;
  }
  private async advance(category: RegistryCategory, expected: number): Promise<number> {
    const result = await this.query<TreeRow>('UPDATE foundation.registry_tree SET version=version+1 WHERE category=$1 AND version=$2 RETURNING version', [validCategory(category),expected]);
    const raw = result.rows[0]?.version;
    const version = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (result.rowCount !== 1 || !Number.isSafeInteger(version)) throw new TenantError('VERSION_CONFLICT');
    return Number(version);
  }
}

function nodeValues(node: RegistryNode): unknown[] {
  const shared = [node.category,node.id,node.parentId,node.category === 'DATASOURCE' ? node.nodeType : null,node.name,node.orderKey,node.state,node.version];
  if (node.category === 'MODULE') return [...shared,node.code,node.serviceName,null,null,null,null,null,null,null,null,node.description];
  if (node.category === 'RESOURCE') return [...shared,node.code ?? null,null,node.clientType,node.resType,node.pagePath,node.icon,node.glyph,null,null,null,node.description];
  if (node.nodeType === 'GROUP') return [...shared,null,null,null,null,null,null,null,null,null,null,node.description];
  return [...shared,null,null,null,null,null,null,null,node.adapterType,node.poolPolicy ? JSON.stringify(node.poolPolicy) : null,node.secretConfigured,node.description];
}
function mapRow(row: NodeRow): RegistryNode {
  const rawVersion = typeof row.version === 'string' && /^\d+$/.test(row.version) ? Number(row.version) : row.version;
  if (!Number.isSafeInteger(rawVersion) || Number(rawVersion) < 1) throw new TenantError('INVALID_TREE');
  const base = { id: row.id,parentId: row.parent_id,name: row.name,orderKey: row.order_key,state: row.state,version: Number(rawVersion) };
  if (row.category === 'MODULE') return { ...base,category: 'MODULE',code: row.code,serviceName: row.service_name,description: row.description };
  if (row.category === 'RESOURCE') return { ...base,category: 'RESOURCE',...(row.code === null ? {} : {code:row.code}),clientType: row.client_type,resType: row.res_type,pagePath: row.page_path,icon: row.icon,glyph: row.glyph,description: row.description };
  if (row.node_type === 'GROUP') return { ...base,category: 'DATASOURCE',nodeType: 'GROUP',description: row.description };
  if (row.node_type !== 'SOURCE' || row.adapter_type === null || row.secret_configured === null) throw new TenantError('INVALID_TREE');
  return { ...base,category: 'DATASOURCE',nodeType: 'SOURCE',adapterType: row.adapter_type,...(row.pool_policy === null ? {} : { poolPolicy: row.pool_policy }),secretConfigured: row.secret_configured,description: row.description };
}
function validCategory(value: unknown): RegistryCategory { if (value === 'MODULE' || value === 'RESOURCE' || value === 'DATASOURCE') return value; throw new TenantError('INVALID_INPUT'); }
function validId(value: unknown): string { if (typeof value === 'string' && value.length > 0 && value.trim() === value) return value; throw new TenantError('INVALID_INPUT'); }
