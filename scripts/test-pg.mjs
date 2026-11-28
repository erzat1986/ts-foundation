import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { waitForStablePostgres } from './postgres-readiness.mjs';
const filters = process.argv.slice(2);
const files = readdirSync('tests/pg').filter(f => f.endsWith('.spec.ts') && (filters.length === 0 || filters.some(s => f.includes(s))));
if (files.length === 0 || filters.some(s => !files.some(f => f.includes(s)))) throw new Error('Unknown PG test selection');
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
let isolationFlag;
if (nodeMajor > 23 || (nodeMajor === 23 && nodeMinor >= 6)) {
  isolationFlag = '--test-isolation=none';
} else if ((nodeMajor === 22 && nodeMinor >= 8) || nodeMajor === 23) {
  isolationFlag = '--experimental-test-isolation=none';
}
if (!isolationFlag) throw new Error('PostgreSQL tests require Node.js >=22.8.0 for deterministic test scheduling');
const project = `tsf-tenant-${randomUUID().slice(0, 8)}`;
const compose = ['compose', '-p', project, '-f', 'compose.test.yaml'];
let result = 1;
try {
  const up = spawnSync('docker', [...compose, 'up', '-d', '--wait'], { stdio: 'inherit' });
  if (up.status !== 0) throw new Error('PG_TEST_ENVIRONMENT_FAILED');
  await waitForStablePostgres(() => {
    const probe = spawnSync('docker', [...compose, 'exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'foundation_test', '-Atqc', 'SELECT pg_postmaster_start_time()'], { encoding: 'utf8', timeout: 1_000 });
    return probe.status === 0 ? probe.stdout.trim() : null;
  });
  result = 0;
  // spec间串行且进程隔离：避免 advisory lock 用例互相持锁，也避免所有文件
  // 顶层setup提前创建的短期身份在前序spec运行期间过期。
  for (const file of files) {
    console.log(`[pg] ${file}`);
    const test = spawnSync(process.execPath, [isolationFlag, '--import', 'tsx', '--test', `tests/pg/${file}`], {
      stdio: 'inherit', env: { ...process.env, TS_FOUNDATION_TEST_PROJECT: project },
    });
    if (test.status !== 0) { result = test.status ?? 1; break; }
  }
} finally {
  // 只清理由本次随机project创建的一次性环境，失败也必须收口。
  const cleanup = spawnSync('docker', [...compose, 'down', '--volumes', '--remove-orphans'], { stdio: 'inherit' });
  if (cleanup.status !== 0) result = 1;
  process.exitCode = result;
}
