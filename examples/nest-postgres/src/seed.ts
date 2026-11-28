import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { EXAMPLE_MODULE_ID, EXAMPLE_ORDERS_RESOURCE, EXAMPLE_ROUTE_ALIAS } from './example-contract.js';
import { PgRoutePublisher, PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import type { Pool, PoolClient } from 'pg';

export interface ExampleSeed {
  readonly tenantId: string;
  readonly subjectId: string;
  /** 仅返回给本地调用者；不得写日志、README 或持久化到仓库。 */
  readonly credential: string;
}

/** 写入可重复的本地身份、授权和发布路由，不提供对外注册或登录端点。 */
export async function seedExample(
  pool: Pool, prefix = 'sample', options: {
    readonly grantOrders?: boolean;
    /** 按最近祖先到最远祖先排列，用于演示层级继承。 */
    readonly ancestors?: readonly { readonly id: string; readonly name: string }[];
  } = {},
): Promise<ExampleSeed> {
  if (!/^[a-z0-9-]{1,48}$/.test(prefix)) throw new Error('EXAMPLE_SEED_PREFIX_INVALID');
  const tenantId = `${prefix}-root`;
  const subjectId = `${prefix}-admin`;
  const ancestors = validateExampleAncestors(options.ancestors ?? [], tenantId);
  const client = await pool.connect();
  let transaction = false;
  let broken = false;
  try {
    await client.query('BEGIN');
    transaction = true;
    await client.query('SELECT pg_advisory_xact_lock(73011, hashtext($1))', [prefix]);
    for (let index = ancestors.length - 1; index >= 0; index--) {
      const ancestor = ancestors[index]!;
      const parentId = ancestors[index + 1]?.id ?? null;
      await insertTenant(client, ancestor.id, parentId, ancestor.name, 'Local sample ancestor');
    }
    await insertTenant(client, tenantId, ancestors[0]?.id ?? null, 'Example tenant', 'Local sample tenant');
    const closure = new Map<string, number>([[tenantId, 0]]);
    ancestors.forEach((ancestor, index) => closure.set(ancestor.id, index + 1));
    for (const [ancestorId, depth] of closure) {
      await insertClosure(client, ancestorId, ancestorId, 0);
      if (ancestorId !== tenantId) await insertClosure(client, ancestorId, tenantId, depth);
    }
    for (let index = 0; index < ancestors.length; index++) {
      for (let descendantIndex = index + 1; descendantIndex < ancestors.length; descendantIndex++) {
        await insertClosure(client, ancestors[descendantIndex]!.id, ancestors[index]!.id, descendantIndex - index);
      }
    }
    const identities = new PgSessionIdentityAdapter(client);
    await identities.registerSubject(subjectId);
    await client.query(
      "INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1) ON CONFLICT(tenant_id,subject_id) DO NOTHING",
      [tenantId, subjectId],
    );
    await client.query(
      "INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'SUBTREE',$3,ARRAY['*'],false,'ACTIVE',1) ON CONFLICT(id) DO NOTHING",
      [`${prefix}-tenant-admin`, subjectId, tenantId],
    );
    await client.query(`
      INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code,service_name)
      VALUES('MODULE',$1,'Example orders',$1,'ACTIVE',1,$1,$1)
      ON CONFLICT(category,id) DO NOTHING
    `, [EXAMPLE_MODULE_ID]);
    await client.query(`
      INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
      VALUES('DATASOURCE',$1,'SOURCE','Example data source',$1,'ACTIVE',1,'postgres',true)
      ON CONFLICT(category,id) DO NOTHING
    `, [`${EXAMPLE_MODULE_ID}-source`]);
    await client.query(
      "INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version) VALUES($1,$2,$3,$4,$5,'TENANT_FIRST',true,'ACTIVE',1) ON CONFLICT(id) DO NOTHING",
      [`${prefix}-orders-binding`, tenantId, EXAMPLE_MODULE_ID, EXAMPLE_ROUTE_ALIAS, `${EXAMPLE_MODULE_ID}-source`],
    );
    if (options.grantOrders !== false) {
      await client.query(
        "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,$4,ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2) ON CONFLICT(id) DO NOTHING",
        [`${prefix}-orders-grant`, subjectId, tenantId, EXAMPLE_ORDERS_RESOURCE],
      );
    }
    const credential = await identities.issueSession(subjectId, 30 * 60_000);
    const actor = await new TenantContextFactory(identities, { async assertCanSelect() {} }).create(credential, tenantId);
    await new PgRoutePublisher(pool).publishInTransaction(actor, { tenantId, moduleId: EXAMPLE_MODULE_ID, alias: EXAMPLE_ROUTE_ALIAS }, client);
    await client.query('COMMIT');
    transaction = false;
    return { tenantId, subjectId, credential };
  } catch (error) {
    if (transaction) {
      try { await client.query('ROLLBACK'); } catch { broken = true; }
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

function validateExampleAncestors(value: unknown, tenantId: string): readonly { readonly id: string; readonly name: string }[] {
  if (!Array.isArray(value)) throw new Error('EXAMPLE_SEED_ANCESTORS_INVALID');
  const ids = new Set<string>();
  const ancestors: Array<{ readonly id: string; readonly name: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('EXAMPLE_SEED_ANCESTORS_INVALID');
    const id = Object.getOwnPropertyDescriptor(item, 'id');
    const name = Object.getOwnPropertyDescriptor(item, 'name');
    if (!id || !('value' in id) || !name || !('value' in name)
      || typeof id.value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id.value)
      || id.value === tenantId || ids.has(id.value)
      || typeof name.value !== 'string' || name.value.length < 1 || name.value.length > 200 || name.value.trim() !== name.value) {
      throw new Error('EXAMPLE_SEED_ANCESTORS_INVALID');
    }
    ids.add(id.value);
    ancestors.push(Object.freeze({ id: id.value, name: name.value }));
  }
  return Object.freeze(ancestors);
}

async function insertTenant(client: PoolClient, id: string, parentId: string | null, name: string, description: string): Promise<void> {
  const inserted = await client.query('INSERT INTO foundation.tenant(id,parent_id,name,description,order_key,local_state,provisioning_state,isolation_mode,version)\n'
    + "VALUES($1,$2,$3,$4,'a','ACTIVE','READY','SHARED',1) ON CONFLICT(id) DO NOTHING RETURNING id", [id, parentId, name, description]);
  if (inserted.rowCount === 1) return;
  const existing = await client.query<{ parent_id: string | null; name: string }>(
    'SELECT parent_id,name FROM foundation.tenant WHERE id=$1 FOR UPDATE', [id]);
  if (existing.rows[0]?.parent_id !== parentId || existing.rows[0]?.name !== name) throw new Error('EXAMPLE_SEED_HIERARCHY_CONFLICT');
}

async function insertClosure(client: PoolClient, ancestorId: string, descendantId: string, depth: number): Promise<void> {
  const inserted = await client.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth)\n'
    + 'VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING depth', [ancestorId, descendantId, depth]);
  if (inserted.rowCount === 1) return;
  const existing = await client.query<{ depth: number }>(
    'SELECT depth FROM foundation.tenant_closure WHERE ancestor_id=$1 AND descendant_id=$2 FOR UPDATE', [ancestorId, descendantId]);
  if (Number(existing.rows[0]?.depth) !== depth) throw new Error('EXAMPLE_SEED_HIERARCHY_CONFLICT');
}
