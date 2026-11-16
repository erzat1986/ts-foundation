import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgBusinessPermitService } from '@ts-foundation/tenant-postgres';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

const subjectId = `business-subject-${randomUUID()}`;
await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [subjectId]);
const session = (await fixture.pool.query<{ id: string }>(
  "INSERT INTO foundation.identity_session(subject_id,token_hash,expires_at,session_version) VALUES($1,$2,clock_timestamp()+interval '1 hour',1) RETURNING id::text AS id",
  [subjectId, randomUUID().replaceAll('-', '').padEnd(64, 'a')],
)).rows[0]!;
const identity = { subjectId, sessionRef: session.id, identityVersion: 1, verifiedAt: new Date().toISOString() };
const factory = new TenantContextFactory({ async verify() { return identity; } }, { async assertCanSelect() {} });
const actor = await factory.create('test-credential', 'grant-child');
const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 1000 });
const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000 });

await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('grant-root','root','ACTIVE','READY','SHARED',1),('grant-child','child','ACTIVE','READY','SHARED',1),('grant-other','other','ACTIVE','READY','SHARED',1)");
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('grant-root','grant-root',0),('grant-child','grant-child',0),('grant-root','grant-child',1),('grant-other','grant-other',0)");
await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('grant-child',$1,'ACTIVE',1)", [subjectId]);

async function addGrant(options: { id: string; target: string; actions?: string[]; descendants?: boolean; expires?: string; state?: 'ACTIVE' | 'REVOKED' }) {
  await fixture.pool.query(
    'INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$2)',
    [options.id, subjectId, options.target, 'reports', options.actions ?? ['read'], options.descendants ?? false,
      new Date(Date.now() - 60_000), options.expires ?? new Date(Date.now() + 60_000), options.state ?? 'ACTIVE'],
  );
}

test('PostgreSQL permit uses current identity, effective ancestors, exact action and active unexpired grants', async () => {
  await addGrant({ id: 'grant-no-descendants', target: 'grant-root' });
  const scope = { targetTenantId: 'grant-child', resource: 'reports', action: 'read' };
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
  await fixture.pool.query("UPDATE foundation.access_grant SET include_descendants=true WHERE id='grant-no-descendants'");
  let successfulEffectId = '';
  const result = await permits.runAuthorizedOperation(actor, scope, 'READ', async permit => {
    successfulEffectId = permit.effectId;
    assert.equal(permit.signal.aborted, false);
    return 'business-result';
  });
  assert.equal(result, 'business-result');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [successfulEffectId])).rows[0]!.state, 'SUCCEEDED');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('grant-other',$1,'ACTIVE',1)", [subjectId]);
  await addGrant({ id: 'write-uncertain-grant', target: 'grant-other', actions: ['write'] });
  const uncertainScope = { targetTenantId: 'grant-other', resource: 'reports', action: 'write' };
  const singleConnectionPool = new Pool({ ...fixture.pool.options, max: 1, connectionTimeoutMillis: 1000 });
  try {
    const singleConnectionPermits = new PgBusinessPermitService(singleConnectionPool, { lockTimeoutMs: 1000 });
    let unknownEffectId = '';
    await assert.rejects(singleConnectionPermits.runAuthorizedOperation(actor, uncertainScope, 'WRITE', async permit => {
      unknownEffectId = permit.effectId;
      throw new Error('external outcome not confirmed');
    }), /external outcome not confirmed/);
    assert.equal((await singleConnectionPool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [unknownEffectId])).rows[0]!.state, 'UNKNOWN');
  } finally { await singleConnectionPool.end(); }
  let unsupportedOperationCalled = false;
  await assert.rejects(Reflect.apply(permits.runAuthorizedOperation, permits, [actor, scope, 'EFFECT', async () => {
    unsupportedOperationCalled = true;
  }]), /INVALID_INPUT/);
  assert.equal(unsupportedOperationCalled, false);

  const write = { ...scope, action: 'write' };
  await assert.rejects(permits.runAuthorizedOperation(actor, write, 'WRITE', async () => 'unreachable'), /FORBIDDEN/);
  await barrier.prepare(actor, { kind: 'GRANT', targetId: 'grant-no-descendants', expectedVersion: 1 }, async () => {});
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='INACTIVE' WHERE id='grant-root'");
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
});

test('external effect remains UNKNOWN until its registered provider proves an outcome, without replaying execution', async () => {
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE' WHERE id='grant-root'");
  await addGrant({ id: 'effect-grant', target: 'grant-child' });
  let resolved: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  let lookups = 0;
  const service = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId: 'test-provider',
      async execute({ effectId }) {
        executions++;
        return { receiptReference: `receipt:${effectId}` };
      },
      async resolve() { lookups++; return resolved; },
    }],
  });
  const pending = await service.runAuthorizedEffect(actor, { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, 'test-provider');
  assert.equal(pending.status, 'UNKNOWN');
  assert.equal(executions, 1);
  assert.equal(lookups, 1);
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'grant-child', expectedVersion: 1 }, async () => {});
  let mutated = false;
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => { mutated = true; }), 'PENDING');
  assert.equal(mutated, false);

  resolved = 'SUCCEEDED';
  assert.equal((await service.reconcileEffect(pending.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  assert.equal(lookups, 2);
  assert.equal((await fixture.pool.query('SELECT state,provider_id,receipt_reference FROM foundation.security_effect WHERE id=$1', [pending.effectId])).rows[0]!.state, 'SUCCEEDED');
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => { mutated = true; }), 'COMPLETE');
  assert.equal(mutated, true);
  assert.equal((await service.reconcileEffect(pending.effectId)).status, 'SUCCEEDED');
  assert.equal(lookups, 2);
});

test('external effect rejects unregistered providers and leaves unprovable outcomes UNKNOWN', async () => {
  const scope = { targetTenantId: 'grant-child', resource: 'reports', action: 'read' };
  let executions = 0;
  const noProviders = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000 });
  await assert.rejects(noProviders.runAuthorizedEffect(actor, scope, 'missing-provider'), /INVALID_INPUT/);
  assert.equal(executions, 0);

  const service = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId: 'uncertain-provider',
      async execute() { executions++; throw new Error('provider timeout'); },
      async resolve() { return 'UNKNOWN'; },
    }],
  });
  const effect = await service.runAuthorizedEffect(actor, scope, 'uncertain-provider');
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal(executions, 1);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'UNKNOWN');
  assert.equal((await service.reconcileEffect(effect.effectId)).status, 'UNKNOWN');
  assert.equal(executions, 1);
});

test('PostgreSQL permit rejects revoked, expired, unrelated-tenant and invalid-session grants', async () => {
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE' WHERE id='grant-root'");
  await fixture.pool.query("UPDATE foundation.access_grant SET state='REVOKED' WHERE id IN ('grant-no-descendants','effect-grant')");
  await addGrant({ id: 'grant-revoked', target: 'grant-child', state: 'REVOKED' });
  await addGrant({ id: 'grant-expired', target: 'grant-child', expires: new Date(Date.now() - 1).toISOString() });
  await addGrant({ id: 'grant-other-tenant', target: 'grant-other' });
  const scope = { targetTenantId: 'grant-child', resource: 'reports', action: 'read' };
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
  await addGrant({ id: 'grant-active', target: 'grant-child' });
  assert.equal(await permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'exact-target'), 'exact-target');
  await fixture.pool.query("UPDATE foundation.membership SET state='REVOKED',version=version+1 WHERE tenant_id='grant-child' AND subject_id=$1", [subjectId]);
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
  await fixture.pool.query('UPDATE foundation.identity_subject SET enabled=false WHERE id=$1', [subjectId]);
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /UNAUTHENTICATED/);
});
