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
  // 这些真实PG用例会显式持有共享/独占advisory锁；让同进程顶层用例串行，
  // 避免超时/断连场景与其他用例互相持锁，造成门禁自身死锁。
  const test = spawnSync(process.execPath, [isolationFlag, '--import', 'tsx', '--test', ...files.map(f => `tests/pg/${f}`)], {
    stdio: 'inherit', env: { ...process.env, TS_FOUNDATION_TEST_PROJECT: project },
  });
  result = test.status ?? 1;
} finally {
  // 只清理由本次随机project创建的一次性环境，失败也必须收口。
  const cleanup = spawnSync('docker', [...compose, 'down', '--volumes', '--remove-orphans'], { stdio: 'inherit' });
  if (cleanup.status !== 0) result = 1;
  process.exitCode = result;
}
