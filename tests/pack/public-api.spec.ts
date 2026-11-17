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

test('authorized database steps expose only the bounded runner and safe error contract', () => {
  const service = postgres.PgBusinessPermitService.prototype;
  assert.equal(typeof service.runAuthorizedSteps, 'function');
  assert.equal(typeof postgres.AuthorizedStepsError, 'function');
  assert.equal('PgSecurityBarrier' in postgres, false);
  assert.equal('getAuthorizedOperationFailure' in postgres, false);
});

test('authorized external effect steps expose the registered-provider runner without internal registry helpers', () => {
  const service = postgres.PgBusinessPermitService.prototype;
  assert.equal(typeof service.runAuthorizedEffectSteps, 'function');
  assert.equal('hasEffectProvider' in service, false);
  assert.equal(typeof postgres.AuthorizedEffectStepsError, 'function');
  assert.equal('isRegisteredEffectProvider' in postgres, false);
});

test('PostgreSQL membership revocation exposes a fixed facade, not caller-controlled security callbacks', () => {
  assert.equal(typeof postgres.PgMembershipService, 'function');
  assert.equal('PgSecurityChangeCoordinator' in postgres, false);
});

test('business grant revocation exposes a fixed actor-authorized facade', () => {
  assert.equal(typeof postgres.PgAccessGrantAdministrationService, 'function');
  assert.equal(typeof postgres.PgAccessGrantAdministrationService.prototype.revokeGrant, 'function');
  assert.equal(typeof postgres.PgAccessGrantAdministrationService.prototype.resumeRevokeGrant, 'function');
  assert.equal('PgSecurityChangeCoordinator' in postgres, false);
});

test('business grant issuance requires the host authority adapter and exposes a fixed facade', () => {
  assert.equal(typeof postgres.PgAccessGrantIssuanceService, 'function');
  assert.equal('PgBusinessGrantRepository' in postgres, false);
});

test('subject disable is exposed only through an actor-authorized facade', () => {
  assert.equal('disableSubject' in postgres.PgSessionIdentityAdapter.prototype, false);
  assert.equal(typeof postgres.PgIdentityAdministrationService, 'function');
  assert.equal(typeof postgres.PgIdentityAdministrationService.prototype.revokeSession, 'function');
  assert.equal(typeof postgres.PgIdentityAdministrationService.prototype.resumeRevokeSession, 'function');
  assert.equal('PgSecurityChangeCoordinator' in postgres, false);
});
