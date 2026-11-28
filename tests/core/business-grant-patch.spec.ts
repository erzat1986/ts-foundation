import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BusinessGrantPatchService } from '../../packages/tenant-core/src/application/business-grant-administration.js';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import type { GrantSecurityTarget } from '../../packages/tenant-core/src/model/security-change.js';
import type { SecurityChangeCoordinator } from '../../packages/tenant-core/src/ports/index.js';

test('recovery rejects malformed persisted grant patch snapshots with a domain error', async () => {
  const actor = { subjectId: 'admin-subject', sessionRef: 'admin-session', identityVersion: 1,
    verifiedAt: '2026-11-27T00:00:00.000Z', selectedTenantId: null };
  const malformed = { kind: 'GRANT', targetId: 'grant-a', expectedVersion: 1, intentOperation: 'GRANT_PATCH',
    patch: { sourceTenantId: null } } as unknown as GrantSecurityTarget;
  const securityChanges = {
    async resume(_actor: unknown, _intentId: string, _kind: string, authorize: (tx: never, target: GrantSecurityTarget) => Promise<void>) {
      return authorize({} as never, malformed);
    },
  } as unknown as SecurityChangeCoordinator;
  const service = new BusinessGrantPatchService({ async transaction() { throw new Error('unexpected transaction'); } },
    () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' }, securityChanges, {} as never);

  await assert.rejects(service.resumePatchGrant(actor, 'intent-a'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
});

test('patch rejects nullish commands with INVALID_INPUT before opening a transaction', async () => {
  let opened = 0;
  const service = new BusinessGrantPatchService({ async transaction() { opened++; throw new Error('must not open'); } },
    () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' }, {} as never, {} as never);

  for (const command of [null, undefined]) {
    await assert.rejects(service.patchGrant({} as never, 'grant-a', command as never),
      (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  }
  assert.equal(opened, 0);
});
