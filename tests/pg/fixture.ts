import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { Pool } from 'pg';
export async function createPgFixture() {
  const project = process.env['TS_FOUNDATION_TEST_PROJECT'];
  if (!project?.startsWith('tsf-tenant-')) throw new Error('Use npm run test:pg for an isolated test database');
  const endpoint = execFileSync('docker', ['compose', '-p', project, '-f', 'compose.test.yaml', 'port', 'postgres', '5432'], { encoding: 'utf8' }).trim();
  const config = { host: '127.0.0.1', port: Number(endpoint.split(':').at(-1)), user: 'postgres', max: 6 };
  const admin = new Pool({ ...config, database: 'foundation_test' });
  // 标识符完全由本夹具生成，不接收外部数据库名。
  const database = `tf_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE ${database}`);
  const pool = new Pool({ ...config, database });
  try { for (const file of readdirSync('packages/tenant-postgres/migrations').filter(f => f.endsWith('.sql')).sort()) await pool.query(readFileSync(`packages/tenant-postgres/migrations/${file}`, 'utf8')); }
  catch (error) { await pool.end(); await admin.end(); throw error; }
  return { pool, async close() { await pool.end(); try { await admin.query(`DROP DATABASE ${database}`); } finally { await admin.end(); } } };
}
