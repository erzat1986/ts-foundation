import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForStablePostgres } from '../../scripts/postgres-readiness.mjs';

test('PostgreSQL readiness rejects options that bypass stable probing', async () => {
  for (const options of [{ timeoutMs: 0 }, { intervalMs: -1 }, { stableReads: 0 }, { stableReads: 1.5 }]) {
    await assert.rejects(waitForStablePostgres(async () => null, options), /POSTGRES_READINESS_OPTIONS_INVALID/);
  }
});

test('PostgreSQL readiness does not accept null probe values even with a valid stable-read count', async () => {
  let probes = 0;
  await assert.rejects(waitForStablePostgres(async () => { probes++; return null; }, {
    timeoutMs: 10, intervalMs: 1, stableReads: 1, sleep: async () => {},
  }), /PG_POSTMASTER_DID_NOT_STABILIZE/);
  assert.ok(probes > 0);
});
