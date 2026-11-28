import { spawnSync } from 'node:child_process';

// Stage discovery, filtering, and selection errors have one owner.
const result = spawnSync(process.execPath, ['scripts/test-stage.mjs', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
