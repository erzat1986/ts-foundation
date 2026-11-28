import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { Pool } from 'pg';
import { resolvePostgresEndpoint } from '../../scripts/postgres-endpoint.mjs';

export { resolvePostgresEndpoint as resolvePgFixtureEndpoint } from '../../scripts/postgres-endpoint.mjs';

async function waitForDatabaseConnectionsToDrain(admin: Pool, database: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (true) {
    const active = await admin.query<{ pid: number }>(
      'SELECT pid FROM pg_stat_activity WHERE datname=$1 LIMIT 1', [database]);
    if (active.rowCount === 0) return;
    if (Date.now() >= deadline) throw new Error('PG_TEST_DATABASE_CONNECTIONS_NOT_DRAINED');
    await delay(10);
  }
}

export async function createPgFixture(beforeMigration?: string) {
  const project = process.env['TS_FOUNDATION_TEST_PROJECT'];
  if (!project?.startsWith('tsf-tenant-')) throw new Error('Use npm run test:pg for an isolated test database');
  const compose = ['compose', '-p', project, '-f', 'compose.test.yaml'];
  const containerId = execFileSync('docker', [...compose, 'ps', '-q', 'postgres'], { encoding: 'utf8' }).trim();
  if (!containerId) throw new Error('PG_TEST_CONTAINER_NOT_FOUND');
  const operatingSystem = execFileSync('docker', ['info', '--format', '{{.OperatingSystem}}'], { encoding: 'utf8' }).trim();
  const networkAddresses = JSON.parse(execFileSync('docker', ['inspect', '--format', '{{json .NetworkSettings.Networks}}', containerId], { encoding: 'utf8' }));
  const publishedEndpoint = execFileSync('docker', [...compose, 'port', 'postgres', '5432'], { encoding: 'utf8' }).trim();
  const { host, port } = resolvePostgresEndpoint(operatingSystem, networkAddresses, publishedEndpoint, `${project}_default`);
  const config = { host, port, user: 'postgres', max: 6 };
  const admin = new Pool({ ...config, database: 'foundation_test' });
  const testDatabases = new Set<string>();
  // 标识符完全由本夹具生成，不接收外部数据库名。
  const database = `tf_${randomUUID().replaceAll('-', '')}`;
  let pool: Pool | undefined;
  let databaseCreated = false;
  let fixturePoolEnded = false;
  let adminPoolEnded = false;
  try {
    await admin.query(`CREATE DATABASE ${database}`);
    databaseCreated = true;
    testDatabases.add(database);
    pool = new Pool({ ...config, database });
    await pool.query(`REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC`);
    for (const file of readdirSync('packages/tenant-postgres/migrations').filter(f => f.endsWith('.sql') && (beforeMigration === undefined || f < beforeMigration)).sort()) {
      await pool.query(readFileSync(`packages/tenant-postgres/migrations/${file}`, 'utf8'));
    }
  } catch (error) {
    try { await pool?.end(); } catch { /* 保留初始化失败原因。 */ }
    if (databaseCreated) {
      try {
        await waitForDatabaseConnectionsToDrain(admin, database);
        await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
      } catch { /* 保留初始化失败原因；外层compose收尾仍会清理临时卷。 */ }
    }
    try { await admin.end(); } catch { /* 保留初始化失败原因。 */ }
    throw error;
  }
  const fixturePool = pool;
  return {
    pool: fixturePool,
    admin,
    database,
    host,
    port,
    trackDatabase(name: string) {
      if (!/^tf_[a-f0-9]{32}$/.test(name)) throw new Error('PG_TEST_DATABASE_NAME_INVALID');
      testDatabases.add(name);
    },
    adminConfig(targetDatabase: string) {
      return { host, port, user: 'postgres', database: targetDatabase };
    },
    async close() {
      if (adminPoolEnded) return;
      let closeFailed = false;
      let closeError: unknown;
      try {
        if (!fixturePoolEnded) {
          try { await fixturePool.end(); } catch (error) { closeFailed = true; closeError = error; }
          finally { fixturePoolEnded = true; }
        }
        for (const name of testDatabases) {
          try {
            await waitForDatabaseConnectionsToDrain(admin, name);
            await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
            testDatabases.delete(name);
          } catch (error) {
            if (!closeFailed) { closeFailed = true; closeError = error; }
          }
        }
      } finally {
        // 保留admin连接和未删库清单，使调用方关闭遗留客户端后可再次调用close。
        if (testDatabases.size === 0) {
          try { await admin.end(); adminPoolEnded = true; } catch (error) { if (!closeFailed) { closeFailed = true; closeError = error; } }
        }
      }
      if (closeFailed) throw closeError;
    },
  };
}
