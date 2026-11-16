import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForStablePostgres } from '../../scripts/postgres-readiness.mjs';

test('PostgreSQL startup ignores the temporary init server and waits for a stable postmaster', async () => {
  const samples = ['init-server', null, 'runtime-server', 'runtime-server', 'runtime-server'];
  let reads = 0;
  await waitForStablePostgres(async () => samples[reads++] ?? null, { stableReads: 3, sleep: async () => {} });
  assert.equal(reads, 5);
});
