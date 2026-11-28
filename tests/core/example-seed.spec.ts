import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seedExample } from '../../examples/nest-postgres/src/seed.js';

test('example seed rejects duplicate and reserved ancestor IDs before opening a connection', async () => {
  let connections = 0;
  const pool = { async connect() { connections++; throw new Error('SHOULD_NOT_CONNECT'); } };
  await assert.rejects(seedExample(pool as never, 'seed-check', {
    ancestors: [{ id: 'parent', name: 'Parent' }, { id: 'parent', name: 'Duplicate' }],
  }), /EXAMPLE_SEED_ANCESTORS_INVALID/);
  await assert.rejects(seedExample(pool as never, 'seed-check', {
    ancestors: [{ id: 'seed-check-root', name: 'Reserved' }],
  }), /EXAMPLE_SEED_ANCESTORS_INVALID/);
  assert.equal(connections, 0);
});
