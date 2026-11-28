import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { TenantError } from '@ts-foundation/tenant-core';
import { createPgTenantMoveApiService, PgSessionIdentityAdapter, type PgTenantMoveApiFactoryOptions } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

async function setup(prefix: string) {
  const subjectId = `${prefix}-admin`;
  const sessions = new PgSessionIdentityAdapter(fixture.pool);
  await sessions.registerSubject(subjectId);
  await fixture.pool.query(
    "INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)",
    [`${prefix}-platform-admin`, subjectId],
  );
  const credential = await sessions.issueSession(subjectId, 600_000);
  await fixture.pool.query(
    "INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)",
    [`${prefix}-administrator`, subjectId],
  );
  await fixture.pool.query(
    "INSERT INTO foundation.identity_subject(id) VALUES($1)", [`${prefix}-reader`],
  );
  await fixture.pool.query(
    "INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'old','ACTIVE','READY','SHARED',1),($2,NULL,'new','ACTIVE','READY','SHARED',1),($3,$1,'source','ACTIVE','READY','SHARED',1),($4,$3,'child','ACTIVE','READY','SHARED',1)",
    [`${prefix}-old`, `${prefix}-new`, `${prefix}-source`, `${prefix}-child`],
  );
  await fixture.pool.query(
    'INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($2,$2,0),($3,$3,0),($4,$4,0),($1,$3,1),($1,$4,2),($3,$4,1)',
    [`${prefix}-old`, `${prefix}-new`, `${prefix}-source`, `${prefix}-child`],
  );
  await fixture.pool.query(
    "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['read'],true,'2025-01-01T00:00:00Z','2027-01-01T00:00:00Z','ACTIVE',1,$2)",
    [`${prefix}-grant`, `${prefix}-reader`, `${prefix}-new`],
  );
  const actor = await new TenantContextFactory(sessions, { async assertCanSelect() {} })
    .create(credential, `${prefix}-old`);
  return { actor, sourceId: `${prefix}-source`, targetId: `${prefix}-new` };
}

test('fixed public factory executes an approved move and persists the hierarchy atomically', async () => {
  const input = await setup(`factory-approved-${randomUUID()}`);
  let approval: { readonly planHash: string; readonly added: readonly unknown[] } | undefined;
  let identityRevalidations = 0;
  const options: PgTenantMoveApiFactoryOptions = {
    clock: { now: () => new Date().toISOString() },
    identityRevalidator: async identity => { assert.equal(identity.subjectId, input.actor.subjectId); identityRevalidations += 1; },
    grantExpansionApproval: { async assertGrantExpansionPreapproved(_actor, request) { approval = request; } },
    nextId: randomUUID,
  };
  const api = createPgTenantMoveApiService(fixture.pool, options);
  const preview = await api.preview(input.actor, input.sourceId, input.targetId, randomUUID(), randomUUID());
  const result = await api.execute(input.actor, input.sourceId, input.targetId, preview.planHash, 1, randomUUID(), randomUUID());

  assert.equal(result.status, 200);
  assert.ok(identityRevalidations >= 2);
  assert.equal(approval?.planHash, preview.planHash);
  assert.ok((approval?.added.length ?? 0) > 0);
  assert.equal((await fixture.pool.query('SELECT parent_id FROM foundation.tenant WHERE id=$1', [input.sourceId])).rows[0]?.parent_id, input.targetId);
  assert.equal((await fixture.pool.query('SELECT depth FROM foundation.tenant_closure WHERE ancestor_id=$1 AND descendant_id=$2', [input.targetId, input.sourceId])).rows[0]?.depth, 1);
});

test('fixed public factory rejects unapproved grant expansion without a partial move', async () => {
  const input = await setup(`factory-denied-${randomUUID()}`);
  const options: PgTenantMoveApiFactoryOptions = {
    clock: { now: () => new Date().toISOString() },
    grantExpansionApproval: { async assertGrantExpansionPreapproved() { throw new TenantError('FORBIDDEN'); } },
    nextId: randomUUID,
  };
  const api = createPgTenantMoveApiService(fixture.pool, options);
  const preview = await api.preview(input.actor, input.sourceId, input.targetId, randomUUID(), randomUUID());

  await assert.rejects(
    api.execute(input.actor, input.sourceId, input.targetId, preview.planHash, 1, randomUUID(), randomUUID()),
    (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN',
  );
  assert.equal((await fixture.pool.query('SELECT parent_id FROM foundation.tenant WHERE id=$1', [input.sourceId])).rows[0]?.parent_id, `${input.sourceId.replace(/-source$/, '')}-old`);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS count FROM foundation.security_intent WHERE target_id=$1 AND state='BLOCKED_AUTH'", [input.sourceId])).rows[0]?.count, 1);
});

test('move facade rejects untrusted contexts before reading or claiming persisted previews', async () => {
  let queryCalls = 0;
  let connectCalls = 0;
  const pool = {
    async query() { queryCalls++; return { rows: [], rowCount: 0 }; },
    async connect() { connectCalls++; throw new Error('untrusted context must be rejected first'); },
  } as never;
  const api = createPgTenantMoveApiService(pool, {
    clock: { now: () => '2026-11-27T00:00:00.000Z' },
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} },
  });
  const untrusted = Object.freeze({ subjectId: 'forged-subject', sessionRef: 'forged-session', identityVersion: 1,
    verifiedAt: '2026-11-27T00:00:00.000Z', selectedTenantId: null });

  await assert.rejects(api.preview(untrusted, 'source', 'target', 'idempotency', 'request'),
    (error: unknown) => error instanceof TenantError && error.code === 'UNTRUSTED_CONTEXT');
  await assert.rejects(api.execute(untrusted, 'source', 'target', 'a'.repeat(64), 1, 'idempotency', 'request'),
    (error: unknown) => error instanceof TenantError && error.code === 'UNTRUSTED_CONTEXT');
  assert.equal(queryCalls, 0);
  assert.equal(connectCalls, 0);
});
