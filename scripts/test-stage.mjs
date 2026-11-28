import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const [stage, ...filters] = process.argv.slice(2);
if (!['core', 'contract', 'workflow', 'http', 'tooling', 'e2e'].includes(stage)) throw new Error('Unknown test stage');

if (stage === 'e2e') {
  const preflight = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/e2e-preflight.mjs'], { stdio: 'inherit' });
  if (preflight.status !== 0) {
    process.exitCode = preflight.status ?? 1;
  } else {
    const cli = 'node_modules/@playwright/test/cli.js';
    const result = spawnSync(process.execPath, [cli, 'test', ...filters], { stdio: 'inherit' });
    process.exitCode = result.status ?? 1;
  }
} else {
  const folder = `tests/${stage}`;
  const extension = stage === 'tooling' ? '.spec.mjs' : '.spec.ts';
  const files = readdirSync(folder).filter(file => file.endsWith(extension) && (filters.length === 0 || filters.some(filter => file.includes(filter))));
  if (!files.length || filters.some(filter => !files.some(file => file.includes(filter)))) throw new Error('Unknown test selection');
  const result = stage === 'tooling'
    ? spawnSync(process.execPath, ['--test', ...files.map(file => `${folder}/${file}`)], { stdio: 'inherit' })
    : spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files.map(file => `${folder}/${file}`)], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
