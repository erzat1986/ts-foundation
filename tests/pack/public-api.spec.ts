import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as postgres from '@ts-foundation/tenant-postgres';

test('internal business authorization query is not exposed outside the security barrier', () => {
  assert.equal('authorizeBusinessPermit' in postgres, false);
});

test('PostgreSQL business permits expose only the receipt-safe database operation runner', () => {
  const service = postgres.PgBusinessPermitService.prototype;
  assert.equal(typeof postgres.PgBusinessPermitService, 'function');
  assert.equal('runAuthorizedOperation' in service, true);
  assert.equal('runAuthorizedEffect' in service, false);
});
