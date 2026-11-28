import assert from 'node:assert/strict';
import test from 'node:test';
import { localComposeDownArgs, withE2ECleanup } from './lifecycle.js';

test('cleanup runs every resource close in order when startup or Playwright fails', async () => {
  const calls: string[] = [];
  await assert.rejects(withE2ECleanup(async () => { throw new Error('PLAYWRIGHT_FAILED'); }, [
    async () => { calls.push('browser'); }, async () => { calls.push('vite'); throw new Error('VITE_CLOSE_FAILED'); },
    async () => { calls.push('nest'); }, async () => { calls.push('pool'); }, async () => { calls.push('compose'); },
    async () => { calls.push('temp'); },
  ]), /PLAYWRIGHT_FAILED/);
  assert.deepEqual(calls, ['browser', 'vite', 'nest', 'pool', 'compose', 'temp']);
});

test('cleanup surfaces its first failure when the run itself succeeded', async () => {
  await assert.rejects(withE2ECleanup(async () => 'ok', [
    async () => { throw new Error('POOL_CLOSE_FAILED'); },
    async () => { throw new Error('COMPOSE_CLEANUP_FAILED'); },
  ]), /POOL_CLOSE_FAILED/);
});

test('startup, readiness, browser, and signal failures all enter the same cleanup path', async () => {
  for (const stage of ['PG_START_FAILED', 'NEST_READY_TIMEOUT', 'VITE_READY_TIMEOUT', 'PLAYWRIGHT_FAILED', 'SIGINT', 'SIGTERM']) {
    let cleaned = false;
    await assert.rejects(withE2ECleanup(async () => { throw new Error(stage); }, [async () => { cleaned = true; }]), new RegExp(stage));
    assert.equal(cleaned, true, `${stage} must clean resources`);
  }
});

test('cleanup preserves falsy work and cleanup failures while still closing every resource', async () => {
  const calls: string[] = [];
  let workRejected = false;
  let workFailure: unknown;
  try {
    await withE2ECleanup(async () => { throw undefined; }, [
      async () => { calls.push('first'); throw new Error('CLEANUP_FAILED'); },
      async () => { calls.push('last'); },
    ]);
  } catch (error) {
    workRejected = true;
    workFailure = error;
  }
  assert.equal(workRejected, true);
  assert.equal(workFailure, undefined);
  assert.deepEqual(calls, ['first', 'last']);

  let cleanupRejected = false;
  let cleanupFailure: unknown;
  try {
    await withE2ECleanup(async () => 'ok', [async () => { throw 0; }]);
  } catch (error) {
    cleanupRejected = true;
    cleanupFailure = error;
  }
  assert.equal(cleanupRejected, true);
  assert.equal(cleanupFailure, 0);
});

test('compose cleanup is fenced to the generated local E2E project and removes its volumes', () => {
  assert.deepEqual(localComposeDownArgs('tsf-tenant-e2e-a1b2c3d4'), [
    'compose', '-p', 'tsf-tenant-e2e-a1b2c3d4', '-f', 'compose.test.yaml', 'down', '--volumes', '--remove-orphans',
  ]);
  assert.throws(() => localComposeDownArgs('production'), /LOCAL_E2E_PROJECT_NAME_INVALID/);
});

test('compose cleanup accepts its file as an argument instead of relying on an array index', () => {
  assert.deepEqual(localComposeDownArgs('tsf-tenant-e2e-a1b2c3d4', '/tmp/fixture compose.yaml'), [
    'compose', '-p', 'tsf-tenant-e2e-a1b2c3d4', '-f', '/tmp/fixture compose.yaml', 'down', '--volumes', '--remove-orphans',
  ]);
});
