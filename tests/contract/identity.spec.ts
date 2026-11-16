import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IdentityService } from '../../packages/tenant-core/src/index.js';
const valid = { subjectId: 'subject', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z' };
test('identity adapter output is validated and privilege-shaped extra fields are dropped', async () => {
  let received: unknown;
  const service = new IdentityService({ async verify(credential) { received = credential; return { ...valid, admin: true }; } });
  const identity = await service.verifyIdentity('opaque');
  assert.equal(received, 'opaque');
  assert.deepEqual(identity, { ...valid, verifiedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(Object.isFrozen(identity), true);
  for (const patch of [{ subjectId: '' }, { sessionRef: '' }, { identityVersion: 0 }, { verifiedAt: 'invalid' }]) {
    await assert.rejects(new IdentityService({ async verify() { return { ...valid, ...patch }; } }).verifyIdentity('opaque'), /UNAUTHENTICATED/);
  }
});
