import test from 'node:test';
import assert from 'node:assert/strict';
import { composeProjectArgs, withComposeProject } from '../../scripts/compose-lifecycle.mjs';

test('Compose lifecycle is bound to a validated random project and removes only its own volumes', async () => {
  const calls = [];
  const run = async (command, args) => { calls.push([command, args]); return { status: 0 }; };
  await withComposeProject('tsf-example-test-123', 'examples/nest-postgres/compose.yaml', run, async base => {
    assert.deepEqual(base, ['compose', '-p', 'tsf-example-test-123', '-f', 'examples/nest-postgres/compose.yaml']);
    await run('docker', [...base, 'up', '-d', 'postgres']);
  });
  assert.deepEqual(calls, [['docker', [
    'compose', '-p', 'tsf-example-test-123', '-f', 'examples/nest-postgres/compose.yaml', 'up', '-d', 'postgres',
  ]], ['docker', [
    'compose', '-p', 'tsf-example-test-123', '-f', 'examples/nest-postgres/compose.yaml',
    'down', '--volumes', '--remove-orphans',
  ]]]);
  await assert.rejects(async () => composeProjectArgs('../untrusted', 'compose.yaml'), /COMPOSE_PROJECT_INPUT_INVALID/);
});

test('Compose lifecycle cleans the named project after an operation fails', async () => {
  const calls = [];
  const run = async (command, args) => { calls.push([command, args]); return { status: 0 }; };
  await assert.rejects(withComposeProject('tsf-example-fail-123', 'compose.yaml', run, async () => {
    throw new Error('INTENTIONAL_TEST_FAILURE');
  }), /INTENTIONAL_TEST_FAILURE/);
  assert.deepEqual(calls[0]?.[1].slice(-3), ['down', '--volumes', '--remove-orphans']);
  assert.equal(calls[0]?.[1][2], 'tsf-example-fail-123');
});

test('Compose cleanup failure preserves both the workload failure and cleanup failure', async () => {
  const workloadError = new Error('WORKLOAD_FAILED');
  await assert.rejects(withComposeProject('tsf-example-both-123', 'compose.yaml', async () => {
    throw new Error('CLEANUP_FAILED');
  }, async () => { throw workloadError; }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, workloadError);
    assert.deepEqual(error.errors.map(item => item.message), ['WORKLOAD_FAILED', 'CLEANUP_FAILED']);
    return true;
  });
});
