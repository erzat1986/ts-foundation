import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test as nodeTest } from 'node:test';
import { createTenantE2EFixtures, tenantE2EFixtureEnvironment, tenantE2EFixtureKeys } from '../e2e-host/manifest.ts';

const repository = resolve(import.meta.dirname, '../..');
// Hook semantics require Linux/POSIX execution, Python 3, and executable mode bits.
const test = process.platform === 'linux' ? nodeTest : nodeTest.skip;

function createClone() {
  const root = mkdtempSync(join(tmpdir(), 'tenant-gitnexus-hooks-'));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  cpSync(join(repository, '.githooks'), join(root, '.githooks'), { recursive: true });
  mkdirSync(join(root, 'scripts'));
  cpSync(join(repository, 'scripts/install-gitnexus-hooks.py'), join(root, 'scripts/install-gitnexus-hooks.py'));
  cpSync(join(repository, 'scripts/gitnexus-refresh.py'), join(root, 'scripts/gitnexus-refresh.py'));
  return root;
}

function configureGit(root) {
  execFileSync('git', ['config', 'user.name', 'Graph Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'graph-test@example.invalid'], { cwd: root });
}

function fakeGitNexus(root) {
  const cli = join(root, 'fake-gitnexus.py');
  writeFileSync(cli, `#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys

if os.environ.get('FAKE_GITNEXUS_MODE') == 'fail':
    print('simulated graph refresh failure', file=sys.stderr)
    raise SystemExit(17)

if sys.argv[1] == 'analyze':
    root = Path(subprocess.check_output(['git', 'rev-parse', '--show-toplevel'], text=True).strip()).resolve()
    head = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    registry = Path(os.environ['GITNEXUS_HOME']) / 'registry.json'
    registry.parent.mkdir(parents=True, exist_ok=True)
    registry.write_text(json.dumps([{'path': str(root), 'lastCommit': head}]))
`);
  chmodSync(cli, 0o755);
  return cli;
}

function graphEnv(root, mode) {
  return {
    ...process.env,
    FAKE_GITNEXUS_MODE: mode,
    GITNEXUS_CLI: fakeGitNexus(root),
    GITNEXUS_HOME: join(root, 'graph-home'),
    GITNEXUS_STORAGE_ROOT: join(root, 'graph-cache'),
  };
}

function createE2EPreflightFixture() {
  const root = mkdtempSync(join(tmpdir(), 'tenant-e2e-preflight-'));
  const storageState = join(root, 'state.json');
  const seedManifest = join(root, 'seed.json');
  writeFileSync(storageState, JSON.stringify({
    cookies: [{ name: 'tenant_session', value: 'fixture-token', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
    origins: [{ origin: 'http://127.0.0.1:3000', localStorage: [] }],
  }));
  const fixtures = createTenantE2EFixtures('hooks-12345678');
  const values = tenantE2EFixtureEnvironment(fixtures);
  writeFileSync(seedManifest, JSON.stringify(Object.fromEntries(tenantE2EFixtureKeys.map(name => [name, fixtures[name]]))));
  return {
    root,
    storageState,
    seedManifest,
    env: {
      ...process.env,
      ...values,
      TENANT_E2E_STORAGE_STATE: storageState,
      TENANT_E2E_SEED_MANIFEST: seedManifest,
    },
  };
}

test('installer creates executable post-commit and pre-push hooks and is idempotent', t => {
  const root = createClone();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('python3', ['scripts/install-gitnexus-hooks.py'], { cwd: root });
  const hooks = join(root, '.git/hooks');
  for (const name of ['post-commit', 'pre-push']) {
    const hook = join(hooks, name);
    assert.equal(existsSync(hook), true);
    assert.match(readFileSync(hook, 'utf8'), /gitnexus-refresh\.py/);
  }
  execFileSync('python3', ['scripts/install-gitnexus-hooks.py'], { cwd: root });
  assert.match(readFileSync(join(hooks, 'pre-push'), 'utf8'), /gitnexus-refresh\.py/);
});

test('installer refuses a custom hook before changing any hook', t => {
  const root = createClone();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hooks = join(root, '.git/hooks');
  mkdirSync(hooks, { recursive: true });
  const custom = '#!/bin/sh\necho retain-custom-hook\n';
  writeFileSync(join(hooks, 'pre-push'), custom, { mode: 0o755 });
  const result = spawnSync('python3', ['scripts/install-gitnexus-hooks.py'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(hooks, 'post-commit')), false);
  assert.equal(readFileSync(join(hooks, 'pre-push'), 'utf8'), custom);
});

test('installer refuses a comment-only non-executable hook that mentions GitNexus', t => {
  const root = createClone();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hooks = join(root, '.git/hooks');
  mkdirSync(hooks, { recursive: true });
  const malformed = '#!/bin/sh\n# gitnexus-refresh.py is installed here\n';
  const prePush = join(hooks, 'pre-push');
  writeFileSync(prePush, malformed, { mode: 0o644 });
  chmodSync(prePush, 0o644);

  const result = spawnSync('python3', ['scripts/install-gitnexus-hooks.py'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to overwrite custom pre-push hook/);
  assert.equal(existsSync(join(hooks, 'post-commit')), false);
  assert.equal(readFileSync(prePush, 'utf8'), malformed);
  assert.equal(statSync(prePush).mode & 0o111, 0);
});

test('installer refuses a dangling hook symlink without writing through it', t => {
  const root = createClone();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hooks = join(root, '.git/hooks');
  mkdirSync(hooks, { recursive: true });
  const victim = join(root, '.git', 'outside-hook-target');
  symlinkSync('../../outside-hook-target', join(hooks, 'pre-push'));

  const result = spawnSync('python3', ['scripts/install-gitnexus-hooks.py'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(victim), false);
  assert.match(result.stderr, /Refusing to overwrite non-regular pre-push hook/);
});

test('installer resolves tracked templates from a linked worktree and installs its shared hooks', t => {
  const root = createClone();
  const linked = join(root, 'linked-worktree');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['config', 'user.name', 'Graph Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'graph-test@example.invalid'], { cwd: root });
  writeFileSync(join(root, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: root });
  execFileSync('git', ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD'], { cwd: root });

  execFileSync('python3', ['scripts/install-gitnexus-hooks.py'], { cwd: linked });
  const hookPath = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: linked, encoding: 'utf8' }).trim();
  const hookRoot = hookPath.startsWith('/') ? hookPath : resolve(linked, hookPath);
  const postCommit = join(hookRoot, 'post-commit');
  assert.equal(existsSync(postCommit), true);
  assert.match(readFileSync(postCommit, 'utf8'), /gitnexus-refresh\.py/);
  assert.notEqual(statSync(postCommit).mode & 0o111, 0);
});

test('post-commit records refresh failure and a later successful refresh clears the marker', t => {
  const root = createClone();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  configureGit(root);
  execFileSync('python3', ['scripts/install-gitnexus-hooks.py'], { cwd: root });
  writeFileSync(join(root, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });

  const failedCommit = spawnSync('git', ['commit', '--quiet', '-m', 'fixture'], {
    cwd: root,
    env: graphEnv(root, 'fail'),
    encoding: 'utf8',
  });
  assert.equal(failedCommit.status, 0, failedCommit.stderr);
  const commonGit = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim();
  const marker = join(root, commonGit, 'graph-refresh-failed');
  assert.equal(existsSync(marker), true);
  assert.match(readFileSync(marker, 'utf8'), /returned non-zero exit status 17/);

  execFileSync('python3', ['scripts/gitnexus-refresh.py'], {
    cwd: root,
    env: graphEnv(root, 'success'),
  });
  assert.equal(existsSync(marker), false);
});

test('pre-push blocks a push when GitNexus cannot align the index with HEAD', t => {
  const root = createClone();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  configureGit(root);
  const remote = join(root, 'remote.git');
  execFileSync('git', ['init', '--bare', '--quiet', remote]);
  execFileSync('python3', ['scripts/install-gitnexus-hooks.py'], { cwd: root });
  writeFileSync(join(root, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], {
    cwd: root,
    env: graphEnv(root, 'success'),
  });
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: root });

  const push = spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/main'], {
    cwd: root,
    env: graphEnv(root, 'fail'),
    encoding: 'utf8',
  });
  assert.notEqual(push.status, 0);
  assert.match(`${push.stdout}\n${push.stderr}`, /simulated graph refresh failure/);
  assert.notEqual(spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/main'], { cwd: remote }).status, 0);
});

test('TypeScript test wrapper delegates stage validation to the dispatcher', () => {
  const result = spawnSync(process.execPath, ['scripts/test-ts.mjs', 'tooling', 'tenant-react-style'], {
    cwd: repository, encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test('E2E preflight accepts a complete external-host contract and rejects embedded URL credentials', t => {
  const fixture = createE2EPreflightFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const script = join(repository, 'scripts/e2e-preflight.mjs');
  const valid = { ...fixture.env, TENANT_E2E_BASE_URL: 'http://127.0.0.1:3000' };
  assert.equal(spawnSync(process.execPath, [script], { cwd: repository, env: valid }).status, 0);
  const unsafe = { ...valid, TENANT_E2E_BASE_URL: 'https://user:password@example.test' };
  assert.notEqual(spawnSync(process.execPath, [script], { cwd: repository, env: unsafe }).status, 0);
});

test('E2E preflight ignores auxiliary storage-state hosts but requires a matching host entry', t => {
  const fixture = createE2EPreflightFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const script = join(repository, 'scripts/e2e-preflight.mjs');
  const env = { ...fixture.env, TENANT_E2E_BASE_URL: 'http://127.0.0.1:3000' };

  const auxiliaryCookie = {
    cookies: [{ name: 'tenant_session', value: 'must-not-be-printed', domain: 'attacker.example', path: '/' }],
    origins: [{ origin: 'http://127.0.0.1:3000', localStorage: [] }],
  };
  writeFileSync(fixture.storageState, JSON.stringify(auxiliaryCookie));
  assert.equal(spawnSync(process.execPath, [script], { cwd: repository, env }).status, 0);

  const unrelatedOnly = {
    cookies: [{ name: 'tenant_session', value: 'must-not-be-printed', domain: 'attacker.example', path: '/' }],
    origins: [{ origin: 'https://attacker.example', localStorage: [] }],
  };
  writeFileSync(fixture.storageState, JSON.stringify(unrelatedOnly));
  const originResult = spawnSync(process.execPath, [script], { cwd: repository, env, encoding: 'utf8' });
  assert.notEqual(originResult.status, 0);
  assert.match(originResult.stderr, /TENANT_E2E_STORAGE_STATE_HAS_NO_BASE_URL_ENTRY/);
  assert.ok(!originResult.stderr.includes('must-not-be-printed'));
});

test('E2E preflight rejects empty or stale external seed-manifest values', t => {
  const fixture = createE2EPreflightFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const script = join(repository, 'scripts/e2e-preflight.mjs');
  const valid = { ...fixture.env, TENANT_E2E_BASE_URL: 'http://127.0.0.1:3000' };
  const manifest = JSON.parse(readFileSync(fixture.seedManifest, 'utf8'));

  const results = [
    { ...manifest, CREATE_PARENT_ID: '' },
    { ...manifest, CREATE_PARENT_ID: 'stale-fixture-id' },
  ].map(invalidManifest => {
    writeFileSync(fixture.seedManifest, JSON.stringify(invalidManifest));
    return spawnSync(process.execPath, [script], { cwd: repository, env: valid, encoding: 'utf8' });
  });
  assert.ok(results.every(result => result.status !== 0), results.map(result => `${result.stdout}\n${result.stderr}`).join('\n'));
  assert.ok(results.every(result => result.stderr.includes('CREATE_PARENT_ID')));
  assert.ok(results.every(result => !result.stderr.includes('stale-fixture-id')));
});

test('direct Playwright config invocation applies the same E2E preflight validation', t => {
  const fixture = createE2EPreflightFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const env = { ...fixture.env, TENANT_E2E_BASE_URL: 'https://user:password@example.test' };
  const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--list', '--config', 'playwright.config.ts'], {
    cwd: repository, env: { ...process.env, ...env }, encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /without embedded credentials/);
});
