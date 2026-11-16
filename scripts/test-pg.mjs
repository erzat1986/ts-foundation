import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const filters = process.argv.slice(2);
const files = readdirSync('tests/pg').filter(f => f.endsWith('.spec.ts') && (filters.length === 0 || filters.some(s => f.includes(s))));
if (files.length === 0 || filters.some(s => !files.some(f => f.includes(s)))) throw new Error('Unknown PG test selection');
const project = `tsf-tenant-${randomUUID().slice(0, 8)}`;
const compose = ['compose', '-p', project, '-f', 'compose.test.yaml'];
let result = 1;
try {
  const up = spawnSync('docker', [...compose, 'up', '-d', '--wait'], { stdio: 'inherit' });
  if (up.status !== 0) throw new Error('PG_TEST_ENVIRONMENT_FAILED');
  const test = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files.map(f => `tests/pg/${f}`)], {
    stdio: 'inherit', env: { ...process.env, TS_FOUNDATION_TEST_PROJECT: project },
  });
  result = test.status ?? 1;
} finally {
  // 只清理由本次随机project创建的一次性环境，失败也必须收口。
  const cleanup = spawnSync('docker', [...compose, 'down', '--volumes', '--remove-orphans'], { stdio: 'inherit' });
  if (cleanup.status !== 0) result = 1;
  process.exitCode = result;
}
