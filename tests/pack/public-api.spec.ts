import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as postgres from '@ts-foundation/tenant-postgres';

test('internal business authorization query is not exposed outside the security barrier', () => {
  assert.equal('authorizeBusinessPermit' in postgres, false);
});

test('PostgreSQL business permits expose receipt-bound effect execution and reconciliation', () => {
  const service = postgres.PgBusinessPermitService.prototype;
  assert.equal(typeof postgres.PgBusinessPermitService, 'function');
  assert.equal('runAuthorizedOperation' in service, true);
  assert.equal('runAuthorizedEffect' in service, true);
  assert.equal('reconcileEffect' in service, true);
});

test('PostgreSQL membership revocation exposes a fixed facade, not caller-controlled security callbacks', () => {
  assert.equal(typeof postgres.PgMembershipService, 'function');
  assert.equal('PgSecurityChangeCoordinator' in postgres, false);
});
