import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('AI_INTEGRATION_DATABASE_URL_REQUIRED');
const businessAdminConnectionString = process.env.TENANT_DATA_ADMIN_DATABASE_URL;
if (!businessAdminConnectionString) throw new Error('AI_INTEGRATION_BUSINESS_ADMIN_URL_REQUIRED');
const pool = new Pool({ connectionString, max: 4 });
let businessPool;
try {
  const migrations = join(process.cwd(), 'node_modules/@ts-foundation/tenant-postgres/migrations');
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    await pool.query(readFileSync(join(migrations, file), 'utf8'));
  }
  await pool.query('CREATE DATABASE tenant_data');
  // 只允许数据面角色与数据库管理员连接；撤销 PUBLIC 的默认数据库权限。
  await pool.query('REVOKE ALL PRIVILEGES ON DATABASE tenant_data FROM PUBLIC');
  await pool.query('GRANT CONNECT ON DATABASE tenant_data TO postgres, example_runtime');
  businessPool = new Pool({ connectionString: businessAdminConnectionString, max: 2 });
  await businessPool.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
  // 数据面迁移必须运行在租户业务库；它与控制面迁移属于不同数据库边界。
  await businessPool.query(readFileSync(join(migrations, 'data-plane', '001-effect-commit.sql'), 'utf8'));
  await businessPool.query(readFileSync('examples/nest-postgres/src/tenant-business.sql', 'utf8'));
  await businessPool.query('GRANT USAGE ON SCHEMA foundation_data TO example_runtime');
  await businessPool.query('GRANT SELECT ON foundation_data.example_order, foundation_data.example_file TO example_runtime');
} finally {
  await businessPool?.end();
  await pool.end();
}
