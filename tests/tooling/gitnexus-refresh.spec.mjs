import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const repository = resolve(import.meta.dirname, '../..');

function createRepo() {
  const root = mkdtempSync(join(tmpdir(), 'tenant-gitnexus-refresh-'));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Graph Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'graph-test@example.invalid'], { cwd: root });
  writeFileSync(join(root, 'source.ts'), 'export const graphTest = true;\n');
  execFileSync('git', ['add', 'source.ts'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: root });
  const home = join(root, 'tool-home');
  const cli = join(root, 'fake-gitnexus.mjs');
  mkdirSync(home);
  writeFileSync(cli, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.env.FAIL_GITNEXUS === '1' && process.argv[2] === 'analyze') process.exit(9);
if (process.argv[2] === 'analyze') {
  const root = process.argv[3];
  const name = process.argv[5];
  if (process.env.GITNEXUS_TEST_LOG) appendFileSync(process.env.GITNEXUS_TEST_LOG, 'start ' + root + '\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  const actualCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const lastCommit = process.env.STALE_GITNEXUS === '1' ? 'stale-commit' : actualCommit;
  mkdirSync(process.env.GITNEXUS_HOME, { recursive: true });
  if (process.env.GITNEXUS_TEST_NAMES) appendFileSync(process.env.GITNEXUS_TEST_NAMES, name + '\\n');
  const registryPath = join(process.env.GITNEXUS_HOME, 'registry.json');
  let registry = [];
  try { registry = JSON.parse(readFileSync(registryPath, 'utf8')); } catch {}
  writeFileSync(registryPath, JSON.stringify([...registry.filter(entry => entry.path !== root), { path: root, name, lastCommit }]));
  if (process.env.GITNEXUS_TEST_LOG) appendFileSync(process.env.GITNEXUS_TEST_LOG, 'end ' + root + '\\n');
}
`);
  chmodSync(cli, 0o755);
  return { root, home, cli };
}

test('refresh checks registry HEAD, marks failures, and clears the marker after recovery', t => {
  const { root, home, cli } = createRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nested = join(root, 'nested');
  mkdirSync(nested);
  const helper = join(repository, 'scripts/gitnexus-refresh.py');
  const commonGit = join(root, '.git');
  const env = { ...process.env, HOME: home, GITNEXUS_HOME: join(home, '.gitnexus'), GITNEXUS_CLI: cli };

  const failed = spawnSync('python3', [helper], { cwd: nested, env: { ...env, FAIL_GITNEXUS: '1' }, encoding: 'utf8' });
  assert.notEqual(failed.status, 0);
  assert.equal(existsSync(join(commonGit, 'graph-refresh-failed')), true);

  const stale = spawnSync('python3', [helper], { cwd: root, env: { ...env, STALE_GITNEXUS: '1' }, encoding: 'utf8' });
  assert.notEqual(stale.status, 0);
  assert.equal(existsSync(join(commonGit, 'graph-refresh-failed')), true);

  const recovered = spawnSync('python3', [helper], { cwd: root, env, encoding: 'utf8' });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(existsSync(join(commonGit, 'graph-refresh-failed')), false);
  const registry = JSON.parse(readFileSync(join(home, '.gitnexus/registry.json'), 'utf8'));
  assert.equal(registry[0].lastCommit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim());
});

function createNamedRepo(root) {
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Graph Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'graph-test@example.invalid'], { cwd: root });
  writeFileSync(join(root, 'source.ts'), 'export const graphTest = true;\n');
  execFileSync('git', ['add', 'source.ts'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: root });
}

function runRefresh(cwd, env) {
  return new Promise((resolveResult, reject) => {
    const child = spawn('python3', [join(repository, 'scripts/gitnexus-refresh.py')], { cwd, env, stdio: 'pipe' });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolveResult() : reject(new Error(`refresh failed (${code}): ${stderr}`)));
  });
}

test('refresh serializes concurrent repository updates sharing one GitNexus home', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tenant-gitnexus-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'workspace-a', 'api');
  const second = join(root, 'workspace-b', 'api');
  createNamedRepo(first);
  createNamedRepo(second);
  const { home, cli } = createRepo();
  const sharedHome = join(home, '.gitnexus-shared');
  const log = join(root, 'events.log');
  const env = { ...process.env, HOME: home, GITNEXUS_HOME: sharedHome, GITNEXUS_STORAGE_ROOT: join(home, 'storage'),
    GITNEXUS_CLI: cli, GITNEXUS_TEST_LOG: log };
  const results = await Promise.allSettled([runRefresh(first, env), runRefresh(second, env)]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled']);
  const events = readFileSync(log, 'utf8').trim().split('\n');
  let active = 0;
  for (const event of events) {
    if (event.startsWith('start ')) active += 1;
    else active -= 1;
    assert.ok(active <= 1, `overlapping GitNexus analyze calls: ${events.join(', ')}`);
  }
  assert.equal(active, 0);
  rmSync(home, { recursive: true, force: true });
});

test('refresh serializes different GitNexus homes sharing one storage root', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tenant-gitnexus-storage-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'workspace-a', 'api');
  const second = join(root, 'workspace-b', 'api');
  createNamedRepo(first);
  createNamedRepo(second);
  const { home, cli } = createRepo();
  const storage = join(home, 'shared-storage');
  const log = join(root, 'events.log');
  const common = { ...process.env, HOME: home, GITNEXUS_STORAGE_ROOT: storage,
    GITNEXUS_CLI: cli, GITNEXUS_TEST_LOG: log };
  const results = await Promise.allSettled([
    runRefresh(first, { ...common, GITNEXUS_HOME: join(home, 'home-a') }),
    runRefresh(second, { ...common, GITNEXUS_HOME: join(home, 'home-b') }),
  ]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled']);
  const events = readFileSync(log, 'utf8').trim().split('\n');
  let active = 0;
  for (const event of events) {
    if (event.startsWith('start ')) active += 1;
    else active -= 1;
    assert.ok(active <= 1, `overlapping GitNexus analyze calls: ${events.join(', ')}`);
  }
  assert.equal(active, 0);
  rmSync(home, { recursive: true, force: true });
});

test('default aliases distinguish repositories with the same directory name', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tenant-gitnexus-alias-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'workspace-a', 'api');
  const second = join(root, 'workspace-b', 'api');
  createNamedRepo(first);
  createNamedRepo(second);
  const { home, cli } = createRepo();
  const names = join(root, 'aliases.log');
  const env = { ...process.env, HOME: home, GITNEXUS_HOME: join(home, '.gitnexus-shared'),
    GITNEXUS_STORAGE_ROOT: join(home, 'storage'), GITNEXUS_CLI: cli, GITNEXUS_TEST_NAMES: names };
  await runRefresh(first, env);
  await runRefresh(second, env);
  const aliases = readFileSync(names, 'utf8').trim().split('\n');
  assert.notEqual(aliases[0], aliases[1]);
  rmSync(home, { recursive: true, force: true });
});
