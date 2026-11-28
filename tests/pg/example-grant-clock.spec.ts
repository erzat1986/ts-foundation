import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgSessionIdentityAdapter } from '@ts-foundation/tenant-postgres';
import { createExampleApplication } from '../../examples/nest-postgres/src/application.js';
import { seedExample } from '../../examples/nest-postgres/src/seed.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(async () => fixture.close());

test('example grant expiry ceiling follows the injected application clock', async () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const seed = await seedExample(fixture.pool, `grant-clock-${suffix}`);
  const fixedNow = new Date(Date.now() + 365 * 24 * 60 * 60_000);
  const clock = { now: () => fixedNow.toISOString() };
  const app = await createExampleApplication(fixture.pool, {
    clock,
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} },
    createBusinessPool() { throw new Error('UNUSED_BUSINESS_POOL'); },
  });
  try {
    const identity = new PgSessionIdentityAdapter(fixture.pool);
    const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} })
      .create(seed.credential, seed.tenantId);
    const recipientId = `grant-recipient-${suffix}`;
    await identity.registerSubject(recipientId);
    const grant = await app.services.accessGrantIssuance.issueGrant(actor, {
      subjectId: recipientId, targetTenantId: seed.tenantId, resource: 'reports', actions: ['read'],
    });
    assert.equal(grant.expiresAt, new Date(fixedNow.getTime() + 30 * 24 * 60 * 60_000).toISOString());
  } finally {
    await app.close();
  }
});

test('example seed rejects a conflicting existing ancestor hierarchy without overwriting it', async () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const prefix = `seed-hierarchy-${suffix}`;
  const ancestorId = `${prefix}-parent`;
  const seed = await seedExample(fixture.pool, prefix, { ancestors: [{ id: ancestorId, name: 'Expected parent' }] });
  await fixture.pool.query("UPDATE foundation.tenant SET name='Existing different name' WHERE id=$1", [ancestorId]);
  await assert.rejects(seedExample(fixture.pool, prefix, { ancestors: [{ id: ancestorId, name: 'Expected parent' }] }),
    /EXAMPLE_SEED_HIERARCHY_CONFLICT/);
  const row = await fixture.pool.query<{ name: string }>('SELECT name FROM foundation.tenant WHERE id=$1', [ancestorId]);
  assert.deepEqual(row.rows, [{ name: 'Existing different name' }]);
  assert.ok(seed.credential.length > 0);
});
