import { randomUUID } from 'node:crypto';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { authorizeBusinessPermit } from '../../packages/tenant-postgres/src/business-authorization.js';
import type { TransactionQuery } from '../../packages/tenant-postgres/src/tenant-repository.js';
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
const authorize = (scope: { targetTenantId: string; resource: string; action: string }, blocked: readonly string[] = []) =>
  (query: TransactionQuery) => authorizeBusinessPermit(query, actor, scope, blocked, Date.now());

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
  await assert.rejects(barrier.acquire(actor, scope, 'READ', authorize(scope)), /FORBIDDEN/);
  await fixture.pool.query("UPDATE foundation.access_grant SET include_descendants=true WHERE id='grant-no-descendants'");
  const lease = await barrier.acquire(actor, scope, 'READ', authorize(scope));
  await lease.complete();
  await lease.release();

  const write = { ...scope, action: 'write' };
  await assert.rejects(barrier.acquire(actor, write, 'WRITE', authorize(write)), /FORBIDDEN/);
  await assert.rejects(barrier.acquire(actor, scope, 'READ', authorize(scope, ['grant-no-descendants'])), /FORBIDDEN/);
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='INACTIVE' WHERE id='grant-root'");
  await assert.rejects(barrier.acquire(actor, scope, 'READ', authorize(scope)), /FORBIDDEN/);
});

test('PostgreSQL permit rejects revoked, expired, unrelated-tenant and invalid-session grants', async () => {
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE' WHERE id='grant-root'");
  await fixture.pool.query("UPDATE foundation.access_grant SET state='REVOKED' WHERE id='grant-no-descendants'");
  await addGrant({ id: 'grant-revoked', target: 'grant-child', state: 'REVOKED' });
  await addGrant({ id: 'grant-expired', target: 'grant-child', expires: new Date(Date.now() - 1).toISOString() });
  await addGrant({ id: 'grant-other-tenant', target: 'grant-other' });
  const scope = { targetTenantId: 'grant-child', resource: 'reports', action: 'read' };
  await assert.rejects(barrier.acquire(actor, scope, 'READ', authorize(scope)), /FORBIDDEN/);
  await addGrant({ id: 'grant-active', target: 'grant-child' });
  const exactLease = await barrier.acquire(actor, scope, 'READ', authorize(scope));
  await exactLease.complete();
  await exactLease.release();
  await fixture.pool.query("UPDATE foundation.membership SET state='REVOKED',version=version+1 WHERE tenant_id='grant-child' AND subject_id=$1", [subjectId]);
  await assert.rejects(barrier.acquire(actor, scope, 'READ', authorize(scope)), /FORBIDDEN/);
  await fixture.pool.query('UPDATE foundation.identity_subject SET enabled=false WHERE id=$1', [subjectId]);
  await assert.rejects(barrier.acquire(actor, scope, 'READ', authorize(scope)), /UNAUTHENTICATED/);
});
