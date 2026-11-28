import { mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const repositoryRoot = resolve(import.meta.dirname, '..');
const build = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '-b', 'packages/tenant-contracts'], {
  cwd: repositoryRoot,
  stdio: 'inherit',
});
if (build.error) throw build.error;
if (build.status !== 0) throw new Error(`tenant-contracts build failed with status ${build.status ?? 'unknown'}`);

// Build before import so direct invocation cannot consume missing or stale output.
const { serializeTenantApiOpenApi } = await import(new URL('../packages/tenant-contracts/dist/openapi.js', import.meta.url).href);

const outputDirectory = new URL('../packages/tenant-contracts/dist/', import.meta.url);
await mkdir(outputDirectory, { recursive: true });
await writeFile(new URL('openapi.json', outputDirectory), serializeTenantApiOpenApi(), { encoding: 'utf8', mode: 0o644 });
