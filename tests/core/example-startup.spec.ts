import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAndListenExampleApplication } from '../../examples/nest-postgres/src/startup.js';

test('closes the control-plane pool when example application construction fails', async () => {
  const startupError = new Error('nest-bootstrap-failed');
  let poolEndCalls = 0;
  await assert.rejects(createAndListenExampleApplication({ async end() { poolEndCalls++; } }, async () => {
    throw startupError;
  }, 3000), error => error === startupError);
  assert.equal(poolEndCalls, 1);
});

test('preserves startup and cleanup failures while closing both application and pool', async () => {
  const startupError = new Error('listen-failed');
  const closeError = new Error('application-close-failed');
  const poolEndError = new Error('pool-end-failed');
  let poolEndCalls = 0;
  let closeCalls = 0;
  await assert.rejects(createAndListenExampleApplication({ async end() { poolEndCalls++; throw poolEndError; } }, async () => ({
    async listen() { throw startupError; },
    async close() { closeCalls++; throw closeError; },
  }), 3000), error => error instanceof AggregateError
    && error.cause === startupError
    && error.errors.includes(startupError)
    && error.errors.includes(closeError)
    && error.errors.includes(poolEndError));
  assert.equal(closeCalls, 1);
  assert.equal(poolEndCalls, 1);
});
