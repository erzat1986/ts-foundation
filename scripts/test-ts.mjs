import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const [stage, ...filters] = process.argv.slice(2);
if (!['core','contract','workflow'].includes(stage)) throw new Error('Unknown test stage');
const folder = `tests/${stage}`;
const files = readdirSync(folder).filter(f => f.endsWith('.spec.ts') && (filters.length === 0 || filters.some(s => f.includes(s))));
if (!files.length || filters.some(s => !files.some(f => f.includes(s)))) throw new Error('Unknown test selection');
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files.map(f => `${folder}/${f}`)], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
