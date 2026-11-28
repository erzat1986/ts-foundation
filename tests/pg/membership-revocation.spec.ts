import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createTenantMembershipApiHandlers, PgSessionIdentityAdapter, PgMembershipService, PgBusinessPermitService, PgTenantJobQueryService } from '@ts-foundation/tenant-postgres';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
async function createIdentity(subjectId: string) {
  await sessions.registerSubject(subjectId);
  const token = await sessions.issueSession(subjectId, 60_000);
  return { token, context: await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(token, 'member-a') };
}

const admin = await createIdentity('membership-admin');
const target = await createIdentity('membership-target');
const other = await createIdentity('membership-other');
await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('member-a','A','ACTIVE','READY','SHARED',1),('member-b','B','ACTIVE','READY','SHARED',1)");
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('member-a','member-a',0),('member-b','member-b',0)");
await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('membership-admin-grant','membership-admin','PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)");
await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('member-a','membership-target','ACTIVE',1),('member-b','membership-target','ACTIVE',1),('member-a','membership-other','ACTIVE',1)");
for (const identity of ['membership-target', 'membership-other']) await fixture.pool.query(
  "INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,'member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')",
  [`grant-${identity}`, identity],
);
await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-target-b','membership-target','member-b','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
const members = new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 });
const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 100 });

test('membership create API replays the original member result and rejects key reuse with changed input', async () => {
  const memberIdentity = await createIdentity('membership-api-target');
  const handler = createTenantMembershipApiHandlers(members).post_api_v1_tenants_tenantId_members;
  const invocation = {
    operationId: 'post_api_v1_tenants_tenantId_members' as const,
    actor: admin.context,
    requestId: 'membership-api-request',
    path: { tenantId: 'member-a' },
    headers: { 'Idempotency-Key': 'membership-api-key' },
    body: { subjectId: 'membership-api-target' },
  };

  const first = await handler(invocation);
  const replay = await handler({ ...invocation, requestId: 'membership-api-retry' });
  assert.equal(first.status, 201);
  assert.deepEqual(replay.body, first.body);
  assert.equal((first.body as { id: string }).id, memberIdentity.context.subjectId);
  assert.equal((replay.body as { version: number }).version, (first.body as { version: number }).version);
  await assert.rejects(handler({ ...invocation, body: { subjectId: target.context.subjectId } }), /IDEMPOTENCY_CONFLICT/);
  const effects = await fixture.pool.query<{ audit_count: number; outbox_count: number }>(`SELECT
    (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id='membership:member-a:membership-api-target' AND action='member.add') audit_count,
    (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id='membership:member-a:membership-api-target' AND type='member.add') outbox_count`);
  assert.deepEqual(effects.rows[0], { audit_count: 1, outbox_count: 1 });
});

test('tenant member API pages in stable subject order, includes revoked state and binds cursors to tenant', async () => {
  const subjects = ['membership-page-c', 'membership-page-a', 'membership-page-b'];
  for (const subject of subjects) await createIdentity(subject);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('membership-page-tenant','Page tenant','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('membership-page-tenant','membership-page-tenant',0)");
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('membership-page-tenant','membership-page-a','ACTIVE',1),('membership-page-tenant','membership-page-b','REVOKED',2),('membership-page-tenant','membership-page-c','ACTIVE',1)");
  const handler = createTenantMembershipApiHandlers(members).get_api_v1_tenants_tenantId_members;
  const invocation = { operationId: 'get_api_v1_tenants_tenantId_members' as const, actor: admin.context,
    requestId: 'member-page-request', path: { tenantId: 'membership-page-tenant' }, headers: {}, query: { limit: 2 } };
  const first = await handler(invocation);
  const page = first.body as { items: { subjectId: string; state: string }[]; nextCursor: string | null; requestId: string };
  assert.deepEqual(page.items.map(row => row.subjectId), ['membership-page-a', 'membership-page-b']);
  assert.equal(page.items[1]!.state, 'INACTIVE');
  assert.equal(page.requestId, invocation.requestId);
  assert.ok(page.nextCursor);
  const second = await handler({ ...invocation, query: { limit: 2, cursor: page.nextCursor } });
  assert.deepEqual((second.body as { items: { subjectId: string }[] }).items.map(row => row.subjectId), ['membership-page-c']);
  await assert.rejects(handler({ ...invocation, path: { tenantId: 'member-b' }, query: { limit: 2, cursor: page.nextCursor } }), /INVALID_INPUT/);
});

test('membership DELETE API enforces If-Match and returns the completed member DTO', async () => {
  const subject = await createIdentity('membership-delete-api-target');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('member-a','membership-delete-api-target','ACTIVE',3)");
  const handler = createTenantMembershipApiHandlers(members).delete_api_v1_tenants_tenantId_members_recordId_;
  const invocation = { operationId: 'delete_api_v1_tenants_tenantId_members_recordId_' as const, actor: admin.context,
    requestId: 'member-delete-request', path: { tenantId: 'member-a', recordId: subject.context.subjectId },
    headers: { 'If-Match': '"3"' } };

  const result = await handler(invocation);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { id: subject.context.subjectId, subjectId: subject.context.subjectId, state: 'INACTIVE', version: 4 });
  assert.equal((await fixture.pool.query<{ request_id: string }>("SELECT request_id FROM foundation.audit WHERE aggregate_id='membership:member-a:membership-delete-api-target' AND action='member.remove'")).rows[0]?.request_id, invocation.requestId);
  await assert.rejects(handler({ ...invocation, headers: { 'If-Match': '"3"' } }), /VERSION_CONFLICT/);
  await assert.rejects(handler({ ...invocation, headers: { 'If-Match': '3' } }), /INVALID_INPUT/);
});

test('membership DELETE API returns a request-bound job result while a prior permit drains', async () => {
  const subject = await createIdentity('membership-delete-async-target');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES ('member-a','membership-delete-async-target','ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-delete-async-target','membership-delete-async-target','member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
  let entered!: () => void;
  const operationEntered = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const releaseOperation = new Promise<void>(resolve => { release = resolve; });
  const oldPermit = permits.runAuthorizedOperation(subject.context, { targetTenantId: 'member-a', resource: 'reports', action: 'read' }, 'READ', async () => {
    entered();
    await releaseOperation;
  });
  await operationEntered;
  const handler = createTenantMembershipApiHandlers(members).delete_api_v1_tenants_tenantId_members_recordId_;

  const result = await handler({ operationId: 'delete_api_v1_tenants_tenantId_members_recordId_' as const, actor: admin.context,
    requestId: 'member-delete-pending-request', path: { tenantId: 'member-a', recordId: subject.context.subjectId },
    headers: { 'If-Match': '"1"' } });
  const job = result.body as { id: string; state: string; version: number; requestId: string };
  assert.equal(result.status, 202);
  assert.equal(job.state, 'PENDING');
  assert.equal(job.version, 1);
  assert.equal(job.requestId, 'member-delete-pending-request');

  release();
  await oldPermit;
  assert.equal((await members.resumeRemoveMember(admin.context, job.id)).status, 'COMPLETE');
  assert.equal((await fixture.pool.query<{ request_id: string }>("SELECT request_id FROM foundation.audit WHERE aggregate_id='membership:member-a:membership-delete-async-target' AND action='member.remove'")).rows[0]?.request_id, 'member-delete-pending-request');
});

test('membership PATCH persists a complete state snapshot, drains old effects, and keeps the first requestId', async () => {
  const subject = await createIdentity('membership-patch-state-target');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-patch-state-target','ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-patch-state-target','membership-patch-state-target','member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
  let entered!: () => void;
  const effectEntered = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const releaseEffect = new Promise<void>(resolve => { release = resolve; });
  const oldPermit = permits.runAuthorizedOperation(subject.context,{targetTenantId:'member-a',resource:'reports',action:'read'},'READ',async () => {
    entered(); await releaseEffect;
  });
  await effectEntered;
  const handlers = createTenantMembershipApiHandlers(members);
  const invoke = (requestId: string, state: 'ACTIVE'|'INACTIVE' = 'INACTIVE') => handlers.patch_api_v1_tenants_tenantId_members_recordId_({
    operationId:'patch_api_v1_tenants_tenantId_members_recordId_',actor:admin.context,requestId,
    path:{tenantId:'member-a',recordId:subject.context.subjectId},headers:{},query:{},
    body:{expectedVersion:1,state},
  } as never);
  const pending = await invoke('member-patch-first-request');
  assert.equal(pending.status,202);
  const job = pending.body as {id:string;type:string;requestId:string};
  assert.equal(job.type,'MEMBERSHIP_UPDATE');
  assert.equal(job.requestId,'member-patch-first-request');
  const queriedJob=await new PgTenantJobQueryService(fixture.pool).get(admin.context,job.id);
  assert.equal(queriedJob.type,'MEMBERSHIP_UPDATE');
  assert.equal(queriedJob.requestId,'member-patch-first-request');
  assert.equal((await fixture.pool.query("SELECT requested_state FROM foundation.membership_patch_intent WHERE intent_id=$1",[job.id])).rows[0]!.requested_state,'REVOKED');
  assert.deepEqual((await fixture.pool.query("SELECT state,version FROM foundation.membership WHERE tenant_id='member-a' AND subject_id=$1",[subject.context.subjectId])).rows,
    [{state:'ACTIVE',version:1}], 'the membership remains unchanged until its old permit drains');
  const sameIntentReplay=await invoke('member-patch-same-intent-replay');
  assert.equal(sameIntentReplay.status,202);
  assert.equal((sameIntentReplay.body as {id:string}).id,job.id);
  assert.equal((sameIntentReplay.body as {requestId:string}).requestId,'member-patch-first-request');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.membership_patch_intent WHERE intent_id=$1",[job.id])).rows[0]!.n,1);
  await assert.rejects(invoke('member-patch-conflicting-request','ACTIVE'),/CONFLICT/);
  release(); await oldPermit;
  const completed = await invoke('member-patch-retry-request');
  assert.equal(completed.status,200);
  assert.deepEqual(completed.body,{id:subject.context.subjectId,subjectId:subject.context.subjectId,state:'INACTIVE',version:2});
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='membership:member-a:membership-patch-state-target' AND action='member.update' AND request_id='member-patch-first-request'")).rows[0]!.n,1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='membership:member-a:membership-patch-state-target' AND type='member.update'")).rows[0]!.n,1);
});

test('membership PATCH changes the subject under the source membership version and refuses an occupied target', async () => {
  const source = await createIdentity('membership-patch-source');
  const destination = await createIdentity('membership-patch-destination');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-patch-source','ACTIVE',3),('member-a','membership-patch-destination','REVOKED',2)");
  const handler = createTenantMembershipApiHandlers(members).patch_api_v1_tenants_tenantId_members_recordId_;
  const invocation = {operationId:'patch_api_v1_tenants_tenantId_members_recordId_' as const,actor:admin.context,
    requestId:'member-patch-rebind-request',path:{tenantId:'member-a',recordId:source.context.subjectId},headers:{},query:{},
    body:{expectedVersion:3,subjectId:destination.context.subjectId,state:'ACTIVE'}};
  const result = await handler(invocation as never);
  assert.equal(result.status,200);
  assert.deepEqual(result.body,{id:destination.context.subjectId,subjectId:destination.context.subjectId,state:'ACTIVE',version:3});
  const rows = await fixture.pool.query("SELECT subject_id,state,version FROM foundation.membership WHERE tenant_id='member-a' AND subject_id=ANY($1::text[]) ORDER BY subject_id",[[source.context.subjectId,destination.context.subjectId]]);
  assert.deepEqual(rows.rows,[
    {subject_id:destination.context.subjectId,state:'ACTIVE',version:3},
    {subject_id:source.context.subjectId,state:'REVOKED',version:4},
  ]);
  const occupiedTargetIds=[target.context.subjectId,destination.context.subjectId];
  const beforeRejectedPatch=await fixture.pool.query("SELECT subject_id,state,version FROM foundation.membership WHERE tenant_id='member-a' AND subject_id=ANY($1::text[]) ORDER BY subject_id",[occupiedTargetIds]);
  const aggregates=occupiedTargetIds.map(subjectId=>`membership:member-a:${subjectId}`);
  const eventCountsBefore=await fixture.pool.query("SELECT (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id=ANY($1::text[]) AND action='member.update') AS audits,(SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id=ANY($1::text[]) AND type='member.update') AS events",[aggregates]);
  await assert.rejects(handler({...invocation,path:{tenantId:'member-a',recordId:target.context.subjectId},body:{expectedVersion:1,subjectId:destination.context.subjectId}} as never),/VERSION_CONFLICT|CONFLICT/);
  assert.deepEqual((await fixture.pool.query("SELECT subject_id,state,version FROM foundation.membership WHERE tenant_id='member-a' AND subject_id=ANY($1::text[]) ORDER BY subject_id",[occupiedTargetIds])).rows,beforeRejectedPatch.rows);
  assert.deepEqual((await fixture.pool.query("SELECT (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id=ANY($1::text[]) AND action='member.update') AS audits,(SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id=ANY($1::text[]) AND type='member.update') AS events",[aggregates])).rows,eventCountsBefore.rows);
});

test('membership patch intent rejects a destination version outside the PostgreSQL integer range', async () => {
  const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 100 });
  await assert.rejects(barrier.prepare(admin.context, {
    kind: 'MEMBERSHIP', targetId: 'member-a', subjectId: 'membership-target', expectedVersion: 1,
    intentOperation: 'MEMBERSHIP_PATCH', patch: {
      sourceState: 'ACTIVE', destinationSubjectId: 'membership-other',
      destinationExpectedVersion: Number.MAX_SAFE_INTEGER, destinationState: 'REVOKED', requestedState: 'ACTIVE',
    },
  }, async () => undefined, async (query, target, intentId) => {
    if (target.kind !== 'MEMBERSHIP' || !target.patch) throw new Error('TEST_TARGET_MISSING');
    await query(`INSERT INTO foundation.membership_patch_intent(intent_id,source_state,destination_subject_id,destination_expected_version,destination_state,requested_state)
      VALUES($1,$2,$3,$4,$5,$6)`, [intentId, target.patch.sourceState, target.patch.destinationSubjectId,
      target.patch.destinationExpectedVersion, target.patch.destinationState, target.patch.requestedState]);
  }, 'MEMBERSHIP_PATCH'), /INVALID_INPUT/);
});

test('membership revocation persists an exact target intent, blocks only that member and resumes from a new service instance', async () => {
  const scope = { targetTenantId: 'member-a', resource: 'reports', action: 'read' };
  let entered!: () => void;
  const operationEntered = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const releaseOperation = new Promise<void>(resolve => { release = resolve; });
  const oldPermit = permits.runAuthorizedOperation(target.context, scope, 'READ', async () => {
    entered();
    await releaseOperation;
  });
  await operationEntered;

  const pending = await members.removeMember(admin.context, 'member-a', target.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  assert.ok(pending.intentId);
  const saved = await fixture.pool.query('SELECT kind,target_id,subject_id,expected_version,state FROM foundation.security_intent WHERE id=$1', [pending.intentId]);
  assert.deepEqual(saved.rows[0], { kind: 'MEMBERSHIP', target_id: 'member-a', subject_id: 'membership-target', expected_version: 1, state: 'PENDING' });

  await assert.rejects(permits.runAuthorizedOperation(target.context, scope, 'READ', async () => 'must be blocked'), /SECURITY_PENDING/);
  await assert.rejects(members.addMember(admin.context, 'member-a', target.context.subjectId), /SECURITY_PENDING/);
  assert.equal(await permits.runAuthorizedOperation(other.context, scope, 'READ', async () => 'other-member'), 'other-member');
  const otherTenantScope = { targetTenantId: 'member-b', resource: 'reports', action: 'read' };
  assert.equal(await permits.runAuthorizedOperation(target.context, otherTenantScope, 'READ', async () => 'other-tenant'), 'other-tenant');

  release();
  await oldPermit;
  const resumed = await new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(admin.context, pending.intentId);
  assert.equal(resumed.status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT state,version FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-target'")).rows[0].state, 'REVOKED');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='membership:member-a:membership-target' AND action='member.remove'")).rows[0].n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='membership:member-a:membership-target' AND type='member.remove'")).rows[0].n, 1);
  assert.equal((await new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(admin.context, pending.intentId)).status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='membership:member-a:membership-target' AND action='member.remove'")).rows[0].n, 1);
});

test('membership revocation stays pending for an unresolved external effect and completes only after receipt reconciliation', async () => {
  const subject = await createIdentity('membership-effect-target');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-effect-target','ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-effect-target','membership-effect-target','member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  const provider = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{
      providerId: 'membership-effect-provider',
      async execute() { executions++; return { receiptReference: 'receipt-membership-effect' }; },
      async resolve() { return resolution; },
    }],
  });
  const effect = await provider.runAuthorizedEffect(subject.context, { targetTenantId: 'member-a', resource: 'reports', action: 'read' }, 'membership-effect-provider');
  assert.equal(effect.status, 'UNKNOWN');
  const pending = await members.removeMember(admin.context, 'member-a', subject.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.security_intent WHERE id=$1", [pending.intentId])).rows[0].state, 'PENDING');

  resolution = 'SUCCEEDED';
  assert.equal((await provider.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  const resumed = await new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(admin.context, pending.intentId);
  assert.equal(resumed.status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-effect-target'")).rows[0].state, 'REVOKED');
});

test('membership revocation linearizes a committed business write and an in-flight external send across its barrier', async () => {
  const subject = await createIdentity('membership-t14-target');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-t14-target','ACTIVE',1)");
  await fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by)
    VALUES('grant-t14-target','membership-t14-target','member-a','reports',ARRAY['write','send'],false,
      clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')`);
  await fixture.pool.query(`CREATE TABLE IF NOT EXISTS public.app_t14_business_write (
    id text PRIMARY KEY, tenant_id text NOT NULL, subject_id text NOT NULL, value text NOT NULL
  )`);

  let writeEntered!: () => void;
  let releaseWrite!: () => void;
  const writeStarted = new Promise<void>(resolve => { writeEntered = resolve; });
  const holdWrite = new Promise<void>(resolve => { releaseWrite = resolve; });
  let committedWrites = 0;
  const scope = { targetTenantId: 'member-a', resource: 'reports', action: 'write' };
  const oldWrite = permits.runAuthorizedOperation(subject.context, scope, 'WRITE', async () => {
    await fixture.pool.query(`INSERT INTO public.app_t14_business_write(id,tenant_id,subject_id,value)
      VALUES('membership-t14-write','member-a','membership-t14-target','committed-before-revocation')`);
    committedWrites++;
    writeEntered();
    await holdWrite;
  });
  await writeStarted;

  let sendEntered!: () => void;
  let releaseSend!: () => void;
  const sendStarted = new Promise<void>(resolve => { sendEntered = resolve; });
  const holdSend = new Promise<void>(resolve => { releaseSend = resolve; });
  let externalSends = 0;
  let receiptLookups = 0;
  const provider = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 100, effectAdapters: [{
    providerId: 't14-send-provider',
    async execute() {
      externalSends++;
      sendEntered();
      await holdSend;
      return { receiptReference: 'receipt-t14-send' };
    },
    async resolve(_effectId, receiptReference) {
      receiptLookups++;
      assert.equal(receiptReference, 'receipt-t14-send');
      return receiptLookups === 1 ? 'UNKNOWN' : 'SUCCEEDED';
    },
  }] });
  const sendScope = { targetTenantId: 'member-a', resource: 'reports', action: 'send' };
  const oldSend = provider.runAuthorizedEffect(subject.context, sendScope, 't14-send-provider');
  await sendStarted;

  const pending = await members.removeMember(admin.context, 'member-a', subject.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  assert.ok(pending.intentId);
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-t14-target'")).rows[0]!.state, 'ACTIVE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM public.app_t14_business_write WHERE id='membership-t14-write'")).rows[0]!.n, 1,
    'the pre-barrier database write has already committed and must not be described as rolled back');

  let postBarrierWrite = false;
  await assert.rejects(permits.runAuthorizedOperation(subject.context, scope, 'WRITE', async () => { postBarrierWrite = true; }), /SECURITY_PENDING/);
  await assert.rejects(provider.runAuthorizedEffect(subject.context, sendScope, 't14-send-provider'), /SECURITY_PENDING/);
  assert.equal(postBarrierWrite, false);
  assert.equal(externalSends, 1, 'the pending barrier must not start a second external send');

  releaseWrite();
  await oldWrite;
  releaseSend();
  const unknown = await oldSend;
  assert.equal(unknown.status, 'UNKNOWN');
  assert.equal(externalSends, 1, 'the uncertain remote request is not replayed');
  assert.deepEqual((await fixture.pool.query('SELECT state,receipt_reference FROM foundation.security_effect WHERE id=$1', [unknown.effectId])).rows,
    [{ state: 'UNKNOWN', receipt_reference: 'receipt-t14-send' }]);
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.security_intent WHERE id=$1", [pending.intentId])).rows[0]!.state, 'PENDING');

  assert.equal((await provider.reconcileEffect(unknown.effectId)).status, 'SUCCEEDED');
  assert.equal(receiptLookups, 2, 'the initial execute result and later reconciliation each perform one lookup');
  assert.equal((await members.resumeRemoveMember(admin.context, pending.intentId)).status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-t14-target'")).rows[0]!.state, 'REVOKED');
  await assert.rejects(permits.runAuthorizedOperation(subject.context, scope, 'WRITE', async () => { postBarrierWrite = true; }), /FORBIDDEN/);
  await assert.rejects(provider.runAuthorizedEffect(subject.context, sendScope, 't14-send-provider'), /FORBIDDEN/);
  assert.equal(postBarrierWrite, false);
  assert.equal(committedWrites, 1);
  assert.equal(externalSends, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM public.app_t14_business_write WHERE id='membership-t14-write'")).rows[0]!.n, 1);
});

test('membership revocation records CONFLICT if the membership version changes while its intent is pending', async () => {
  const subject = await createIdentity('membership-stale-target');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-stale-target','ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-stale-target','membership-stale-target','member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const provider = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'stale-provider', async execute() { return { receiptReference: 'stale-receipt' }; }, async resolve() { return resolution; } }],
  });
  const effect = await provider.runAuthorizedEffect(subject.context, { targetTenantId: 'member-a', resource: 'reports', action: 'read' }, 'stale-provider');
  const pending = await members.removeMember(admin.context, 'member-a', subject.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  await fixture.pool.query("UPDATE foundation.membership SET version=2 WHERE tenant_id='member-a' AND subject_id='membership-stale-target'");
  resolution = 'SUCCEEDED';
  await provider.reconcileEffect(effect.effectId);
  await assert.rejects(new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(admin.context, pending.intentId), /VERSION_CONFLICT/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0].state, 'CONFLICT');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-stale-target'")).rows[0].state, 'ACTIVE');
});

test('membership revocation records BLOCKED_AUTH if the manager loses authority before resume', async () => {
  const manager = await createIdentity('membership-limited-manager');
  const subject = await createIdentity('membership-auth-target');
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('membership-limited-grant','membership-limited-manager','SUBTREE','member-a',ARRAY['member:manage'],false,'ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('member-a','membership-auth-target','ACTIVE',1)");
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-auth-target','membership-auth-target','member-a','reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,'membership-admin')");
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const provider = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 100,
    effectAdapters: [{ providerId: 'auth-provider', async execute() { return { receiptReference: 'auth-receipt' }; }, async resolve() { return resolution; } }],
  });
  const effect = await provider.runAuthorizedEffect(subject.context, { targetTenantId: 'member-a', resource: 'reports', action: 'read' }, 'auth-provider');
  const pending = await new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).removeMember(manager.context, 'member-a', subject.context.subjectId);
  assert.equal(pending.status, 'PENDING');
  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE id='membership-limited-grant'");
  resolution = 'SUCCEEDED';
  await provider.reconcileEffect(effect.effectId);
  await assert.rejects(new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 }).resumeRemoveMember(manager.context, pending.intentId), /FORBIDDEN/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0].state, 'BLOCKED_AUTH');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.membership WHERE tenant_id='member-a' AND subject_id='membership-auth-target'")).rows[0].state, 'ACTIVE');
});
