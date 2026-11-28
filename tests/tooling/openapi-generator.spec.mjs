import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const repository = resolve(import.meta.dirname, '../..');

test('OpenAPI generator builds fresh tenant-contracts output when invoked standalone', t => {
  const nodeModules = join(repository, 'node_modules');
  assert.equal(existsSync(nodeModules), true, 'install workspace dependencies before running the standalone OpenAPI generator test');
  const fixture = mkdtempSync(join(tmpdir(), 'tsf-openapi-generator-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  mkdirSync(join(fixture, 'packages', 'tenant-contracts'), { recursive: true });
  mkdirSync(join(fixture, 'scripts'), { recursive: true });
  mkdirSync(join(fixture, 'node_modules'), { recursive: true });
  cpSync(join(repository, 'packages', 'tenant-contracts', 'src'), join(fixture, 'packages', 'tenant-contracts', 'src'), { recursive: true });
  cpSync(join(repository, 'packages', 'tenant-contracts', 'tsconfig.json'), join(fixture, 'packages', 'tenant-contracts', 'tsconfig.json'));
  cpSync(join(repository, 'packages', 'tenant-contracts', 'package.json'), join(fixture, 'packages', 'tenant-contracts', 'package.json'));
  cpSync(join(repository, 'tsconfig.base.json'), join(fixture, 'tsconfig.base.json'));
  cpSync(join(repository, 'scripts', 'generate-openapi.mjs'), join(fixture, 'scripts', 'generate-openapi.mjs'));
  // The isolated fixture needs only the compiler and contracts runtime dependency; copying avoids symlink privileges.
  cpSync(join(nodeModules, 'typescript'), join(fixture, 'node_modules', 'typescript'), { recursive: true });
  cpSync(join(nodeModules, 'zod'), join(fixture, 'node_modules', 'zod'), { recursive: true });

  const generated = spawnSync(process.execPath, ['scripts/generate-openapi.mjs'], { cwd: fixture, encoding: 'utf8' });
  assert.equal(generated.status, 0, `${generated.stdout}\n${generated.stderr}`);
  const output = join(fixture, 'packages', 'tenant-contracts', 'dist', 'openapi.json');
  assert.equal(existsSync(output), true);

  const contract = join(fixture, 'packages', 'tenant-contracts', 'src', 'api-contract.ts');
  const source = readFileSync(contract, 'utf8');
  const original = '按原主体当前资格查询工作流';
  assert.ok(source.includes(original), 'fixture must retain a known OpenAPI summary');
  writeFileSync(contract, source.replace(original, `${original} regenerated-marker`));

  const regenerated = spawnSync(process.execPath, ['scripts/generate-openapi.mjs'], { cwd: fixture, encoding: 'utf8' });
  assert.equal(regenerated.status, 0, `${regenerated.stdout}\n${regenerated.stderr}`);
  assert.match(readFileSync(output, 'utf8'), /regenerated-marker/);
});
