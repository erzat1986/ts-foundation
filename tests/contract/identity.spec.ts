import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IdentityService } from '../../packages/tenant-core/src/index.js';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
const valid = { subjectId: 'subject', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z' };
test('identity adapter output is validated and privilege-shaped extra fields are dropped', async () => {
  let received: unknown;
  const service = new IdentityService({ async verify(credential) { received = credential; return { ...valid, admin: true }; } });
  const identity = await service.verifyIdentity('opaque');
  assert.equal(received, 'opaque');
  assert.deepEqual(identity, { ...valid, verifiedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(Object.isFrozen(identity), true);
  for (const patch of [{ subjectId: '' }, { subjectId: ' subject ' }, { subjectId: 's'.repeat(129) },
    { sessionRef: '' }, { sessionRef: ' session ' }, { sessionRef: 's'.repeat(129) }, { identityVersion: 0 }, { verifiedAt: 'invalid' }]) {
    await assert.rejects(new IdentityService({ async verify() { return { ...valid, ...patch }; } }).verifyIdentity('opaque'), /UNAUTHENTICATED/);
  }
});

test('TenantContextFactory does not mark non-canonical verifier identifiers as trusted', async () => {
  for (const patch of [{ subjectId: ' subject ' }, { sessionRef: ' session ' }]) {
    const factory = new TenantContextFactory({ async verify() { return { ...valid, ...patch }; } }, { async assertCanSelect() {} });
    await assert.rejects(factory.create('opaque', null), /UNAUTHENTICATED/);
  }
  const factory = new TenantContextFactory({ async verify() { return valid; } }, { async assertCanSelect() {} });
  await assert.rejects(factory.create('opaque', ' tenant '), /INVALID_INPUT/);
});
