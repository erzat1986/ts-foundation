import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import { SubjectAdministrationService } from '../../packages/tenant-core/src/application/identity-administration.js';

const actor: TenantContext = {
  subjectId: 'admin-subject', sessionRef: 'admin-session', identityVersion: 1,
  verifiedAt: '2026-11-27T00:00:00.000Z', selectedTenantId: null,
};

test('identity administration rejects malformed target and actor values before opening a transaction', async () => {
  let transactionCalls = 0;
  const service = new SubjectAdministrationService({
    async transaction() { transactionCalls++; throw new Error('transaction must not run'); },
  } as never, () => 'unused', { now: () => '2026-11-27T00:00:00.000Z' }, {} as never);
  const invalidInput = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';

  await assert.rejects(service.disableSubject(actor, ' subject '), invalidInput);
  await assert.rejects(service.disableSubject(actor, null as unknown as string), invalidInput);
  await assert.rejects(service.revokeSession(null as unknown as TenantContext, 'target-session'), invalidInput);
  await assert.rejects(service.revokeSession(actor, ' target-session '), invalidInput);

  assert.equal(transactionCalls, 0);
});
