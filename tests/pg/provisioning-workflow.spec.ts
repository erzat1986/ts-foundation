import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { ProvisioningWorkflowRunner, TenantError } from '@ts-foundation/tenant-core';
import type { OpaqueSecretRef, ProvisioningResourceProvider } from '@ts-foundation/tenant-core';
import { PgProvisioningHandoffService, PgSessionIdentityAdapter, PgWorkflowStore } from '@ts-foundation/tenant-postgres';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/uow.js';
import { PgProvisioningWorkflowClaimRepository } from '../../packages/tenant-postgres/src/provisioning-workflow-service.js';
import { PgProvisioningWorkflowService } from '../../packages/tenant-postgres/src/provisioning-workflow-facade.js';
import { createPgFixture } from './fixture.js';

const fixtures: Awaited<ReturnType<typeof createPgFixture>>[] = [];
const fixture = await createPgFixture();
fixtures.push(fixture);
after(async () => { await Promise.all(fixtures.map(fixture => fixture.close())); });

async function seedWorkflow(fixture: Awaited<ReturnType<typeof createPgFixture>>, state: string, initiatorSubjectId: string | null) {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const tenantId = `workflow-${suffix}`;
  const workflowId = `workflow-${suffix}`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'migration','INACTIVE','PENDING','SHARED',1)", [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at) VALUES($1,1,'CREATE_NEW','postgres','profile-migration','schema-v1',$2::jsonb,'legacy-admin','legacy-plan',now())", [tenantId, JSON.stringify([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }])]);
  await fixture.pool.query('INSERT INTO foundation.provisioning_plan_current(tenant_id,version) VALUES($1,1)', [tenantId]);
  const hasAuthorityColumn = (await fixture.pool.query<{ present: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM information_schema.columns WHERE table_schema='foundation' AND table_name='workflow'
      AND column_name='authorized_subject_id') AS present`)).rows[0]?.present === true;
  const columns = hasAuthorityColumn ? ',authorized_subject_id' : '';
  const values = hasAuthorityColumn ? ',$7' : '';
  const parameters = [workflowId, tenantId, state, state === 'RUNNING' ? 'legacy-worker' : null,
    state === 'RUNNING' ? new Date(Date.now() + 60_000) : null, initiatorSubjectId];
  if (hasAuthorityColumn) parameters.push(initiatorSubjectId);
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,owner,lease_until,plan_version,initiator_subject_id${columns})
    VALUES($1,$2,'PROVISION',$3,'CREATE',1,$4,$5,1,$6${values})`, parameters);
  return { workflowId, state };
}

test('PostgreSQL requires terminal provisioning workflows to carry the COMPLETE cursor', async () => {
  const { workflowId } = await seedWorkflow(fixture, 'PENDING', 'workflow-admin');
  await assert.rejects(fixture.pool.query("UPDATE foundation.workflow SET state='BOGUS' WHERE id=$1", [workflowId]),
    error => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query("UPDATE foundation.workflow SET step='BOGUS' WHERE id=$1", [workflowId]),
    error => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query("UPDATE foundation.workflow SET state='COMPLETE',step='VERIFY' WHERE id=$1", [workflowId]),
    error => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await fixture.pool.query("UPDATE foundation.workflow SET step='COMPLETE' WHERE id=$1", [workflowId]);
  const row = await fixture.pool.query<{ state: string; step: string }>('SELECT state,step FROM foundation.workflow WHERE id=$1', [workflowId]);
  assert.deepEqual(row.rows, [{ state: 'PENDING', step: 'COMPLETE' }]);
});

async function setupHandoff(options: { state?: 'PENDING' | 'RUNNING' | 'BLOCKED_AUTH' | 'COMPLETE'; lease?: 'active' | 'expired'; successorScope?: 'PLATFORM' | 'OTHER'; successorEnabled?: boolean; targetKind?: 'CREATE_NEW' | 'ADOPT_EXISTING'; successorSubjectId?: string } = {}) {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const tenantId = `handoff-${suffix}`;
  const managerId = `handoff-manager-${suffix}`;
  const successorId = options.successorSubjectId ?? `handoff-successor-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(managerId);
  await identity.registerSubject(successorId);
  const credential = await identity.issueSession(managerId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, tenantId);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'handoff','INACTIVE','PROVISIONING','SHARED',1)", [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.provisioning_plan(tenant_id,version,target_kind,provider_id,target_ref,migration_policy_id,routes,created_by,request_id,created_at) VALUES($1,1,$2,'postgres','handoff-profile','schema-v1',$3::jsonb,$4,'handoff-plan',now())", [tenantId, options.targetKind ?? 'CREATE_NEW', JSON.stringify([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]),managerId]);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['tenant:provision'],false,'ACTIVE',1)", [`manager-grant-${suffix}`,managerId]);
  if (options.successorScope === 'OTHER') {
    const otherTenant = `outside-${suffix}`;
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'outside','ACTIVE','READY','SHARED',1)", [otherTenant]);
    await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [otherTenant]);
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:provision'],false,'ACTIVE',1)", [`successor-grant-${suffix}`,successorId,otherTenant]);
  } else {
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['tenant:provision'],false,'ACTIVE',1)", [`successor-grant-${suffix}`,successorId]);
  }
  if (options.successorEnabled === false) await fixture.pool.query('UPDATE foundation.identity_subject SET enabled=false WHERE id=$1', [successorId]);
  const workflowId = `handoff-workflow-${suffix}`;
  const state = options.state ?? 'BLOCKED_AUTH';
  const step = state === 'COMPLETE' ? 'COMPLETE' : options.targetKind === 'ADOPT_EXISTING' ? 'ADOPT' : 'CREATE';
  const owner = state === 'RUNNING' ? `old-worker-${suffix}` : null;
  const leaseUntil = options.lease === 'active' ? new Date(Date.now() + 60_000)
    : options.lease === 'expired' ? new Date(Date.now() - 60_000) : null;
  await fixture.pool.query("INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,owner,lease_until,plan_version,initiator_subject_id,authorized_subject_id,handoff_version) VALUES($1,$2,'PROVISION',$3,$4,7,$5,$6,1,$7,$7,0)",
    [workflowId,tenantId,state,step,owner,leaseUntil,managerId]);
  return { tenantId,managerId,successorId,actor,workflowId,service: () => new PgProvisioningHandoffService(fixture.pool) };
}

test('terminal provisioning status requires current workflow subject and management authorization', async () => {
  for (const state of ['COMPLETE', 'BLOCKED_AUTH'] as const) {
    const s = await setupHandoff({ state });
    const identity = new PgSessionIdentityAdapter(fixture.pool);
    const otherId = `unrelated-${s.workflowId}`;
    await identity.registerSubject(otherId);
    const credential = await identity.issueSession(otherId, 60_000);
    const other = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, s.tenantId);
    const repository = new PgProvisioningWorkflowClaimRepository(fixture.pool);

    await assert.rejects(repository.claim(other, s.workflowId, 'other-worker', 60_000),
      (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
    await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [s.managerId]);
    await assert.rejects(repository.claim(s.actor, s.workflowId, 'manager-worker', 60_000),
      (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  }
});

async function installHandoffAuditFailure() {
  const suffix = randomUUID().replaceAll('-', '');
  const fn = `handoff_fail_${suffix}`;
  const trigger = `handoff_fail_${suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${fn}() RETURNS trigger LANGUAGE plpgsql AS $body$ BEGIN RAISE EXCEPTION 'injected handoff audit failure' USING ERRCODE='P0001'; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON foundation.audit FOR EACH ROW EXECUTE FUNCTION foundation.${fn}()`);
  return async () => {
    await fixture.pool.query(`DROP TRIGGER ${trigger} ON foundation.audit`);
    await fixture.pool.query(`DROP FUNCTION foundation.${fn}()`);
  };
}

test('migration backfills authorized subject without reopening completed workflows', async () => {
  const fixture = await createPgFixture('028-provisioning-workflow-authority.sql');
  fixtures.push(fixture);
  const pending = await seedWorkflow(fixture, 'PENDING', 'legacy-admin');
  const complete = await seedWorkflow(fixture, 'COMPLETE', 'completed-admin');

  const migration = readFileSync('packages/tenant-postgres/migrations/028-provisioning-workflow-authority.sql', 'utf8');
  await fixture.pool.query(migration);
  const rows = await fixture.pool.query<{ id: string; state: string; authorized_subject_id: string | null; handoff_version: number }>(
    'SELECT id,state,authorized_subject_id,handoff_version::int AS handoff_version FROM foundation.workflow WHERE id=ANY($1::text[]) ORDER BY state',
    [[pending.workflowId, complete.workflowId]]);

  assert.deepEqual(rows.rows, [
    { id: complete.workflowId, state: 'COMPLETE', authorized_subject_id: 'completed-admin', handoff_version: 0 },
    { id: pending.workflowId, state: 'PENDING', authorized_subject_id: 'legacy-admin', handoff_version: 0 },
  ]);

  await fixture.pool.query("UPDATE foundation.workflow SET authorized_subject_id='successor-admin',handoff_version=1 WHERE id=$1", [pending.workflowId]);
  await assert.rejects(fixture.pool.query('UPDATE foundation.workflow SET handoff_version=0 WHERE id=$1', [pending.workflowId]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
});

test('legacy provisioning row without initiator remains blocked without guessing a subject', async () => {
  const fixture = await createPgFixture('028-provisioning-workflow-authority.sql');
  fixtures.push(fixture);
  const legacy = await seedWorkflow(fixture, 'RUNNING', null);

  const migration = readFileSync('packages/tenant-postgres/migrations/028-provisioning-workflow-authority.sql', 'utf8');
  await fixture.pool.query(migration);
  const result = await fixture.pool.query<{ state: string; authorized_subject_id: string | null; owner: string | null; lease_until: Date | null }>(
    'SELECT state,authorized_subject_id,owner,lease_until FROM foundation.workflow WHERE id=$1', [legacy.workflowId]);

  assert.deepEqual(result.rows, [{ state: 'BLOCKED_AUTH', authorized_subject_id: null, owner: null, lease_until: null }]);
});

test('authorized administrator hands off blocked workflow atomically', async () => {
  const s = await setupHandoff();
  const result = await s.service().handoff(s.actor, s.workflowId, s.successorId);
  const workflow = await fixture.pool.query<{ state: string; authorized_subject_id: string; initiator_subject_id: string; handoff_version: number; step: string; owner: string | null; lease_until: Date | null }>(
    'SELECT state,authorized_subject_id,initiator_subject_id,handoff_version::int AS handoff_version,step,owner,lease_until FROM foundation.workflow WHERE id=$1', [s.workflowId]);
  const audit = await fixture.pool.query<{ actor_id: string; action: string; aggregate_version: number }>(
    'SELECT actor_id,action,aggregate_version FROM foundation.audit WHERE aggregate_id=$1', [s.workflowId]);
  const outbox = await fixture.pool.query<{ type: string; payload: Record<string, unknown> }>(
    'SELECT type,payload FROM foundation.outbox WHERE aggregate_id=$1', [s.workflowId]);

  assert.deepEqual(result, { status: 'HANDED_OFF', authorizedSubjectId: s.successorId, handoffVersion: 1 });
  assert.deepEqual(workflow.rows, [{ state: 'PENDING', authorized_subject_id: s.successorId, initiator_subject_id: s.managerId,
    handoff_version: 1, step: 'CREATE', owner: null, lease_until: null }]);
  assert.deepEqual(audit.rows, [{ actor_id: s.managerId, action: 'tenant.provision.handoff', aggregate_version: 1 }]);
  assert.equal(outbox.rows.length, 1);
  assert.equal(outbox.rows[0]?.type, 'tenant.provision.handed_off');
  assert.deepEqual(outbox.rows[0]?.payload, { workflowId: s.workflowId, tenantId: s.tenantId,
    authorizedSubjectId: s.successorId, handoffVersion: 1 });
  assert.equal(JSON.stringify(outbox.rows[0]?.payload).includes('session'), false);
  assert.equal(JSON.stringify(outbox.rows[0]?.payload).includes('secret'), false);
});

test('handed-off successor resumes with a fresh session and is blocked before the next provider call after grant revocation', async () => {
  const s = await setupHandoff();
  await s.service().handoff(s.actor, s.workflowId, s.successorId);
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  const credential = await identity.issueSession(s.successorId, 60_000);
  const successor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, s.tenantId);
  let providerCalls = 0;
  const service = workflowService(provisioningProvider({ async create() {
    providerCalls++;
    return { status: 'CONFIRMED', resourceRef: 'successor-created-db', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'runtime-secret' as OpaqueSecretRef };
  } }));

  assert.deepEqual(await service.runNext(successor, s.workflowId, 'successor-worker'), { status: 'STEP_COMPLETED', step: 'CREATE' });
  assert.equal(providerCalls, 1);
  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [s.successorId]);
  assert.deepEqual(await service.runNext(successor, s.workflowId, 'successor-worker'), { status: 'BLOCKED_AUTH' });
  assert.equal(providerCalls, 1);
});

test('handoff rejects inactive or out-of-scope successor', async () => {
  const inactive = await setupHandoff({ successorEnabled: false });
  await assert.rejects(inactive.service().handoff(inactive.actor, inactive.workflowId, inactive.successorId),
    (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  const outOfScope = await setupHandoff({ successorScope: 'OTHER' });
  await assert.rejects(outOfScope.service().handoff(outOfScope.actor, outOfScope.workflowId, outOfScope.successorId),
    (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
});

test('handoff rejects an active lease and fences an expired lease', async () => {
  const active = await setupHandoff({ state: 'RUNNING', lease: 'active' });
  await assert.rejects(active.service().handoff(active.actor, active.workflowId, active.successorId),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  const expired = await setupHandoff({ state: 'RUNNING', lease: 'expired' });
  const oldLease = { id: expired.workflowId, owner: `old-worker-${expired.workflowId.replace('handoff-workflow-', '')}`, attempt: 7 };
  const result = await expired.service().handoff(expired.actor, expired.workflowId, expired.successorId);
  assert.equal(result.status, 'HANDED_OFF');
  await assert.rejects(new PgWorkflowStore(fixture.pool).checkpoint(oldLease, 'MIGRATE'),
    (error: unknown) => error instanceof TenantError && error.code === 'LEASE_LOST');
  const row = await fixture.pool.query<{ state: string; owner: string | null; lease_until: Date | null; attempt: number }>(
    'SELECT state,owner,lease_until,attempt FROM foundation.workflow WHERE id=$1', [expired.workflowId]);
  assert.deepEqual(row.rows, [{ state: 'PENDING', owner: null, lease_until: null, attempt: 7 }]);
});

test('handoff validates workflow identifiers while preserving opaque successor subject IDs', async () => {
  const s = await setupHandoff();
  await assert.rejects(s.service().handoff(s.actor, 'bad/workflow', s.successorId),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  await assert.rejects(s.service().handoff(s.actor, s.workflowId, ''),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  const opaqueSubjectId = ' provider|subject-with-space ';
  const opaque = await setupHandoff({ successorSubjectId: opaqueSubjectId });
  const result = await opaque.service().handoff(opaque.actor, opaque.workflowId, opaqueSubjectId);
  assert.equal(result.status, 'HANDED_OFF');
  assert.equal(result.authorizedSubjectId, opaqueSubjectId);
});

test('handoff replay is idempotent and injected audit failure rolls back', async () => {
  const replay = await setupHandoff();
  assert.equal((await replay.service().handoff(replay.actor, replay.workflowId, replay.successorId)).status, 'HANDED_OFF');
  assert.equal((await replay.service().handoff(replay.actor, replay.workflowId, replay.successorId)).status, 'REPLAYED');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1', [replay.workflowId])).rows[0]?.n, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1', [replay.workflowId])).rows[0]?.n, 1);

  const rollback = await setupHandoff();
  const removeFailure = await installHandoffAuditFailure();
  try {
    await assert.rejects(rollback.service().handoff(rollback.actor, rollback.workflowId, rollback.successorId),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'P0001');
    const row = await fixture.pool.query<{ state: string; authorized_subject_id: string | null; handoff_version: number }>(
      'SELECT state,authorized_subject_id,handoff_version::int AS handoff_version FROM foundation.workflow WHERE id=$1', [rollback.workflowId]);
    assert.deepEqual(row.rows, [{ state: 'BLOCKED_AUTH', authorized_subject_id: rollback.managerId, handoff_version: 0 }]);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1', [rollback.workflowId])).rows[0]?.n, 0);
  } finally {
    await removeFailure();
  }
});

test('concurrent claims grant one lease and expired lease increments attempt', async () => {
  const pending = await setupHandoff({ state: 'PENDING' });
  const service = () => new PgProvisioningWorkflowClaimRepository(fixture.pool);
  const claims = await Promise.all([
    service().claim(pending.actor, pending.workflowId, 'worker-a', 60_000),
    service().claim(pending.actor, pending.workflowId, 'worker-b', 60_000),
  ]);
  assert.deepEqual(claims.map(claim => claim.status).sort(), ['BUSY', 'CLAIMED']);
  const row = await fixture.pool.query<{ attempt: number; owner: string; state: string }>(
    'SELECT attempt,owner,state FROM foundation.workflow WHERE id=$1', [pending.workflowId]);
  assert.equal(row.rows[0]?.attempt, 8);
  assert.equal(row.rows[0]?.state, 'RUNNING');

  const expired = await setupHandoff({ state: 'RUNNING', lease: 'expired' });
  const next = await service().claim(expired.actor, expired.workflowId, 'replacement-worker', 60_000);
  assert.equal(next.status, 'CLAIMED');
  if (next.status !== 'CLAIMED') return;
  assert.equal(next.lease.attempt, 8);
  assert.equal((await fixture.pool.query('SELECT owner FROM foundation.workflow WHERE id=$1', [expired.workflowId])).rows[0]?.owner, 'replacement-worker');
});

test('same worker claim renews its active provisioning lease without changing the attempt', async () => {
  const active = await setupHandoff({ state: 'RUNNING', lease: 'active' });
  const owner = `old-worker-${active.workflowId.replace('handoff-workflow-', '')}`;
  const before = (await fixture.pool.query<{ lease_until: Date }>(
    'SELECT lease_until FROM foundation.workflow WHERE id=$1', [active.workflowId])).rows[0]!.lease_until;
  const claim = await new PgProvisioningWorkflowClaimRepository(fixture.pool)
    .claim(active.actor, active.workflowId, owner, 120_000);
  assert.equal(claim.status, 'CLAIMED');
  if (claim.status !== 'CLAIMED') return;
  assert.equal(claim.lease.owner, owner);
  assert.equal(claim.lease.attempt, 7);
  const after = (await fixture.pool.query<{ lease_until: Date }>(
    'SELECT lease_until FROM foundation.workflow WHERE id=$1', [active.workflowId])).rows[0]!.lease_until;
  assert.ok(after.getTime() > before.getTime() + 30_000);
});

test('old attempt cannot checkpoint after authorized takeover', async () => {
  const expired = await setupHandoff({ state: 'RUNNING', lease: 'expired' });
  const oldLease = { id: expired.workflowId, owner: `old-worker-${expired.workflowId.replace('handoff-workflow-', '')}`, attempt: 7 };
  const claim = await new PgProvisioningWorkflowClaimRepository(fixture.pool).claim(expired.actor, expired.workflowId, 'new-worker', 60_000);
  assert.equal(claim.status, 'CLAIMED');
  await assert.rejects(new PgWorkflowStore(fixture.pool).checkpoint(oldLease, 'MIGRATE'),
    (error: unknown) => error instanceof TenantError && error.code === 'LEASE_LOST');
});

test('non-authorized administrator cannot claim without handoff', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(`handoff-other-${s.workflowId}`);
  const subjectId = `handoff-other-${s.workflowId}`;
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, s.tenantId);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['tenant:provision'],false,'ACTIVE',1)", [`other-grant-${s.workflowId}`,subjectId]);
  await assert.rejects(new PgProvisioningWorkflowClaimRepository(fixture.pool).claim(actor, s.workflowId, 'other-worker', 60_000),
    (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  const row = await fixture.pool.query<{ state: string; owner: string | null; attempt: number }>(
    'SELECT state,owner,attempt FROM foundation.workflow WHERE id=$1', [s.workflowId]);
  assert.deepEqual(row.rows, [{ state: 'PENDING', owner: null, attempt: 7 }]);
});

test('matching revoked subject is persisted BLOCKED_AUTH but a different subject cannot block workflow', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  const otherId = `handoff-other-${s.workflowId}`;
  await identity.registerSubject(otherId);
  const credential = await identity.issueSession(otherId, 60_000);
  const other = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, s.tenantId);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['tenant:provision'],false,'ACTIVE',1)", [`other-grant-${s.workflowId}`,otherId]);

  await assert.rejects(new PgProvisioningWorkflowClaimRepository(fixture.pool).claim(other, s.workflowId, 'other-worker', 60_000),
    (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.workflow WHERE id=$1', [s.workflowId])).rows[0]?.state, 'PENDING');

  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [s.managerId]);
  const removeAuditFailure = await installHandoffAuditFailure();
  try {
    await assert.rejects(new PgProvisioningWorkflowClaimRepository(fixture.pool).claim(s.actor, s.workflowId, 'manager-worker', 60_000),
      (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'P0001');
  } finally {
    await removeAuditFailure();
  }
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.workflow WHERE id=$1', [s.workflowId])).rows[0]?.state, 'PENDING');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1', [s.workflowId])).rows[0]?.n, 0);
  const blocked = await new PgProvisioningWorkflowClaimRepository(fixture.pool).claim(s.actor, s.workflowId, 'manager-worker', 60_000);
  assert.deepEqual(blocked, { status: 'BLOCKED_AUTH' });
  const row = await fixture.pool.query<{ state: string; owner: string | null; lease_until: Date | null }>(
    'SELECT state,owner,lease_until FROM foundation.workflow WHERE id=$1', [s.workflowId]);
  assert.deepEqual(row.rows, [{ state: 'BLOCKED_AUTH', owner: null, lease_until: null }]);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='tenant.provision.blocked_auth'", [s.workflowId])).rows[0]?.n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id=$1 AND type='tenant.provision.blocked_auth'", [s.workflowId])).rows[0]?.n, 1);
  const event = await fixture.pool.query<{ payload: Record<string, unknown> }>(
    "SELECT payload FROM foundation.outbox WHERE aggregate_id=$1 AND type='tenant.provision.blocked_auth'", [s.workflowId]);
  assert.deepEqual(event.rows[0]?.payload, { workflowId:s.workflowId,tenantId:s.tenantId,authorizedSubjectId:s.managerId,handoffVersion:0 });
});

function provisioningProvider(overrides: Partial<ProvisioningResourceProvider> = {}): ProvisioningResourceProvider {
  return {
    async create() { return { status: 'CONFIRMED', resourceRef: 'database-created', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'runtime-secret' as OpaqueSecretRef, receiptRef: 'created' }; },
    async lookup() { return { status: 'CONFIRMED', resourceRef: 'database-created', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'runtime-secret' as OpaqueSecretRef, receiptRef: 'lookup' }; },
    async adopt() { return { status: 'CONFIRMED', resourceRef: 'database-adopted', ownership: 'ADOPTED_EXTERNAL', runtimeSecretRef: 'runtime-secret' as OpaqueSecretRef, receiptRef: 'adopted' }; },
    async applyApprovedMigrations() { return { status: 'CONFIRMED', receiptRef: 'migrated' }; },
    async verify() { return { status: 'CONFIRMED', receiptRef: 'verified' }; },
    ...overrides,
  };
}

function workflowService(provider: ProvisioningResourceProvider) {
  return new PgProvisioningWorkflowService(fixture.pool, { provider, clock: { now: () => new Date().toISOString() }, nextId: randomUUID, leaseMs: 60_000 });
}

test('authorization revocation blocks before provider call', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let providerCalls = 0;
  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [s.managerId]);
  const result = await workflowService(provisioningProvider({ async create() { providerCalls++; return { status: 'UNKNOWN' }; } }))
    .runNext(s.actor, s.workflowId, 'revoked-worker');
  assert.deepEqual(result, { status: 'BLOCKED_AUTH' });
  assert.equal(providerCalls, 0);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.workflow WHERE id=$1', [s.workflowId])).rows[0]?.state, 'BLOCKED_AUTH');
});

test('controlled CREATE reconciliation is separately authorized and does not advance the workflow', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  const calls: string[] = [];
  const evidenceRef = 'incident-2026-052';
  const evidenceDigest = createHash('sha256').update(evidenceRef).digest('hex');
  const service = workflowService(provisioningProvider({
    async create() { calls.push('CREATE'); return { status: 'UNKNOWN' }; },
    async reconcileCreate(input, reference) {
      calls.push(`RECONCILE:${reference}`);
      assert.equal(input.workflowId, s.workflowId);
      return { status: 'CONFIRMED', resourceRef: 'database-evidence-confirmed', ownership: 'CREATED_BY_JOB',
        runtimeSecretRef: 'runtime-secret-evidence' as OpaqueSecretRef, evidenceDigest, proof: { evidence: 'verified' } };
    },
    async applyApprovedMigrations() { calls.push('MIGRATE'); return { status: 'UNKNOWN' }; },
    async verify() { calls.push('VERIFY'); return { status: 'UNKNOWN' }; },
  }));
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'evidence-worker'), { status: 'UNKNOWN', step: 'CREATE' });

  const reconciled = await service.reconcileCreateWithEvidence(s.actor, s.workflowId, 'evidence-worker', evidenceRef);

  assert.equal(reconciled.status, 'RECONCILED');
  if (reconciled.status !== 'RECONCILED') assert.fail('expected a recorded reconciliation result');
  assert.equal(reconciled.resource.status, 'RESOURCE_CONFIRMED');
  assert.equal(JSON.stringify(reconciled).includes(evidenceRef), false);
  assert.deepEqual(calls, ['CREATE', `RECONCILE:${evidenceRef}`]);
  const workflow = await fixture.pool.query<{ state: string; step: string }>(
    'SELECT state,step FROM foundation.workflow WHERE id=$1', [s.workflowId]);
  assert.deepEqual(workflow.rows, [{ state: 'RUNNING', step: 'CREATE' }]);
  const event = await fixture.pool.query<{ actor_id: string; action: string }>(
    "SELECT actor_id,action FROM foundation.audit WHERE request_id=$1 AND action='tenant.provisioning-resource.reconciled'", [s.workflowId]);
  assert.deepEqual(event.rows, [{ actor_id: s.managerId, action: 'tenant.provisioning-resource.reconciled' }]);
  const outbox = await fixture.pool.query<{ type: string; payload: Record<string, unknown> }>(
    "SELECT type,payload FROM foundation.outbox WHERE type='tenant.provisioning-resource.reconciled' AND payload->>'workflowId'=$1", [s.workflowId]);
  assert.equal(outbox.rowCount, 1);
  assert.equal(outbox.rows[0]?.payload.evidenceDigest, evidenceDigest);
  assert.equal(JSON.stringify(outbox.rows).includes(evidenceRef), false);

  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'evidence-worker'), { status: 'STEP_COMPLETED', step: 'CREATE' });
  const advanced = await fixture.pool.query<{ step: string }>('SELECT step FROM foundation.workflow WHERE id=$1', [s.workflowId]);
  assert.equal(advanced.rows[0]?.step, 'MIGRATE', 'a separate authorized invocation advances the workflow');
  assert.deepEqual(calls, ['CREATE', `RECONCILE:${evidenceRef}`]);
});

test('controlled CREATE reconciliation reauthorizes after evidence verification before persisting', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let verified = false;
  const service = workflowService(provisioningProvider({
    async create() { return { status: 'UNKNOWN' }; },
    async reconcileCreate() {
      verified = true;
      await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1", [s.managerId]);
      return { status: 'CONFIRMED', resourceRef: 'database-revoked-race', ownership: 'CREATED_BY_JOB',
        runtimeSecretRef: 'runtime-secret-revoked' as OpaqueSecretRef, evidenceDigest: 'd'.repeat(64) };
    },
  }));
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'revoke-race-worker'), { status: 'UNKNOWN', step: 'CREATE' });

  await assert.rejects(service.reconcileCreateWithEvidence(s.actor, s.workflowId, 'revoke-race-worker', 'incident-2026-054'),
    (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');

  assert.equal(verified, true);
  const resource = await fixture.pool.query<{ status: string }>('SELECT status FROM foundation.provisioning_resource WHERE workflow_id=$1', [s.workflowId]);
  assert.deepEqual(resource.rows, [{ status: 'CREATE_UNKNOWN' }]);
  const audit = await fixture.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM foundation.audit WHERE request_id=$1 AND action='tenant.provisioning-resource.reconciled'", [s.workflowId]);
  const outbox = await fixture.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM foundation.outbox WHERE type='tenant.provisioning-resource.reconciled' AND payload->>'workflowId'=$1", [s.workflowId]);
  assert.deepEqual({ audit: audit.rows[0]?.n, outbox: outbox.rows[0]?.n }, { audit: 0, outbox: 0 });
  const workflow = await fixture.pool.query<{ step: string }>('SELECT step FROM foundation.workflow WHERE id=$1', [s.workflowId]);
  assert.equal(workflow.rows[0]?.step, 'CREATE');
});

test('controlled reconciliation rolls resource, audit, and outbox back together on outbox failure', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
  const functionName = `evidence_outbox_fail_${suffix}`;
  const triggerName = `evidence_outbox_fail_${suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN IF NEW.type='tenant.provisioning-resource.reconciled' THEN RAISE EXCEPTION 'injected evidence outbox failure' USING ERRCODE='P0001'; END IF; RETURN NEW; END
    $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.${functionName}()`);
  try {
    const service = workflowService(provisioningProvider({
      async create() { return { status: 'UNKNOWN' }; },
      async reconcileCreate() { return { status: 'CONFIRMED', resourceRef: 'database-rollback', ownership: 'CREATED_BY_JOB',
        runtimeSecretRef: 'runtime-secret-rollback' as OpaqueSecretRef, evidenceDigest: 'e'.repeat(64) }; },
    }));
    assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'rollback-worker'), { status: 'UNKNOWN', step: 'CREATE' });
    await assert.rejects(service.reconcileCreateWithEvidence(s.actor, s.workflowId, 'rollback-worker', 'incident-2026-055'));
    const resource = await fixture.pool.query<{ status: string }>('SELECT status FROM foundation.provisioning_resource WHERE workflow_id=$1', [s.workflowId]);
    assert.deepEqual(resource.rows, [{ status: 'CREATE_UNKNOWN' }]);
    const counts = await fixture.pool.query<{ audit: number; outbox: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.audit WHERE request_id=$1 AND action='tenant.provisioning-resource.reconciled') AS audit,
      (SELECT count(*)::int FROM foundation.outbox WHERE type='tenant.provisioning-resource.reconciled' AND payload->>'workflowId'=$1) AS outbox`, [s.workflowId]);
    assert.deepEqual(counts.rows, [{ audit: 0, outbox: 0 }]);
  } finally {
    await fixture.pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON foundation.outbox`);
    await fixture.pool.query(`DROP FUNCTION IF EXISTS foundation.${functionName}()`);
  }
});

test('concurrent controlled reconciliation is fenced by resource version CAS', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let release!: () => void;
  const bothStarted = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const service = workflowService(provisioningProvider({
    async create() { return { status: 'UNKNOWN' }; },
    async reconcileCreate(_input, reference) {
      calls++;
      if (calls === 2) release();
      await bothStarted;
      return { status: 'CONFIRMED', resourceRef: 'database-concurrent', ownership: 'CREATED_BY_JOB',
        runtimeSecretRef: 'runtime-secret-concurrent' as OpaqueSecretRef,
        evidenceDigest: createHash('sha256').update(reference).digest('hex') };
    },
  }));
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'concurrent-evidence-worker'), { status: 'UNKNOWN', step: 'CREATE' });

  const results = await Promise.allSettled([
    service.reconcileCreateWithEvidence(s.actor, s.workflowId, 'concurrent-evidence-worker', 'incident-a'),
    service.reconcileCreateWithEvidence(s.actor, s.workflowId, 'concurrent-evidence-worker', 'incident-b'),
  ]);

  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const resource = await fixture.pool.query<{ status: string; version: number }>(
    'SELECT status,version::int AS version FROM foundation.provisioning_resource WHERE workflow_id=$1', [s.workflowId]);
  assert.deepEqual(resource.rows, [{ status: 'RESOURCE_CONFIRMED', version: 3 }]);
  const events = await fixture.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM foundation.outbox WHERE type='tenant.provisioning-resource.reconciled' AND payload->>'workflowId'=$1", [s.workflowId]);
  assert.equal(events.rows[0]?.n, 1);
});

test('controlled reconciliation drops evidence after its execution lease is fenced', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  const service = workflowService(provisioningProvider({
    async create() { return { status: 'UNKNOWN' }; },
    async reconcileCreate() {
      await fixture.pool.query("UPDATE foundation.workflow SET owner='replacement-worker',attempt=attempt+1,lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1", [s.workflowId]);
      return { status: 'CONFIRMED', resourceRef: 'database-stale-evidence', ownership: 'CREATED_BY_JOB',
        runtimeSecretRef: 'runtime-secret-stale' as OpaqueSecretRef, evidenceDigest: 'f'.repeat(64) };
    },
  }));
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'fenced-evidence-worker'), { status: 'UNKNOWN', step: 'CREATE' });

  await assert.rejects(service.reconcileCreateWithEvidence(s.actor, s.workflowId, 'fenced-evidence-worker', 'incident-2026-056'),
    (error: unknown) => error instanceof TenantError && error.code === 'LEASE_LOST');
  const resource = await fixture.pool.query<{ status: string }>('SELECT status FROM foundation.provisioning_resource WHERE workflow_id=$1', [s.workflowId]);
  assert.deepEqual(resource.rows, [{ status: 'CREATE_UNKNOWN' }]);
  const events = await fixture.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM foundation.outbox WHERE type='tenant.provisioning-resource.reconciled' AND payload->>'workflowId'=$1", [s.workflowId]);
  assert.equal(events.rows[0]?.n, 0);
});

test('controlled CREATE reconciliation rejects an ADOPT_EXISTING plan before provider invocation', async () => {
  const s = await setupHandoff({ state: 'PENDING', targetKind: 'ADOPT_EXISTING' });
  let providerCalls = 0;
  const service = workflowService(provisioningProvider({
    async reconcileCreate() { providerCalls++; return { status: 'UNKNOWN' }; },
  }));

  await assert.rejects(service.reconcileCreateWithEvidence(s.actor, s.workflowId, 'wrong-plan-worker', 'incident-2026-057'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');

  assert.equal(providerCalls, 0);
  const workflow = await fixture.pool.query<{ step: string }>('SELECT step FROM foundation.workflow WHERE id=$1', [s.workflowId]);
  assert.equal(workflow.rows[0]?.step, 'ADOPT');
});

test('transient identity revalidation failure leaves provisioning workflow retryable', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  const repository = new PgProvisioningWorkflowClaimRepository(fixture.pool, {
    identityRevalidator: async () => { throw new TenantError('RETRYABLE_CONFLICT'); },
  });
  await assert.rejects(repository.claim(s.actor,s.workflowId,'retry-after-identity-recovery',60_000),
    (error: unknown) => error instanceof TenantError && error.code === 'RETRYABLE_CONFLICT');
  assert.deepEqual((await fixture.pool.query('SELECT state,owner,lease_until FROM foundation.workflow WHERE id=$1',[s.workflowId])).rows,
    [{state:'PENDING',owner:null,lease_until:null}]);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action='tenant.provision.blocked_auth'",[s.workflowId])).rows[0]?.n,0);
});

test('parent not READY blocks child provisioning before provider call', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  const parentId = `unready-parent-${s.tenantId}`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'parent','INACTIVE','PROVISIONING','SHARED',1)", [parentId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [parentId]);
  await fixture.pool.query('UPDATE foundation.tenant SET parent_id=$1 WHERE id=$2', [parentId,s.tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$2,1)', [parentId,s.tenantId]);
  let providerCalls = 0;
  await assert.rejects(workflowService(provisioningProvider({ async create() { providerCalls++; return { status: 'UNKNOWN' }; } }))
    .runNext(s.actor, s.workflowId, 'child-worker'), (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal(providerCalls, 0);
});

test('target tenant must remain provisionable before a workflow lease is claimed', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let providerCalls = 0;
  const service = workflowService(provisioningProvider({ async create() {
    providerCalls++;
    return { status: 'UNKNOWN' };
  } }));

  for (const [column, value] of [['provisioning_state', 'READY'], ['provisioning_state', 'FAILED'], ['local_state', 'ARCHIVED']] as const) {
    await fixture.pool.query("UPDATE foundation.tenant SET local_state='INACTIVE',provisioning_state='PROVISIONING' WHERE id=$1", [s.tenantId]);
    await fixture.pool.query(`UPDATE foundation.tenant SET ${column}=$1 WHERE id=$2`, [value, s.tenantId]);
    await assert.rejects(service.runNext(s.actor, s.workflowId, `invalid-target-${value}`),
      (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
    assert.equal(providerCalls, 0);
    const workflow = await fixture.pool.query<{ state: string; owner: string | null; attempt: number }>(
      'SELECT state,owner,attempt FROM foundation.workflow WHERE id=$1', [s.workflowId]);
    assert.deepEqual(workflow.rows, [{ state: 'PENDING', owner: null, attempt: 7 }]);
  }

  const activeTarget = await setupHandoff({ state: 'PENDING' });
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE' WHERE id=$1", [activeTarget.tenantId]);
  assert.deepEqual(await service.runNext(activeTarget.actor, activeTarget.workflowId, 'valid-active-target'),
    { status: 'UNKNOWN', step: 'CREATE' });
  assert.equal(providerCalls, 1);
});

test('execution rechecks target and ancestor lifecycle state after claiming and before provider calls', async () => {
  for (const scope of ['target','ancestor'] as const) {
    const s = await setupHandoff({ state: 'PENDING' });
    const parentId = `provision-parent-${randomUUID().replaceAll('-','').slice(0,16)}`;
    if (scope === 'ancestor') {
      await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'parent','ACTIVE','READY','SHARED',1)",[parentId]);
      await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($1,$2,1)',[parentId,s.tenantId]);
      await fixture.pool.query('UPDATE foundation.tenant SET parent_id=$1 WHERE id=$2',[parentId,s.tenantId]);
    }
    const base = new PgProvisioningWorkflowClaimRepository(fixture.pool);
    const workflows = Object.create(base) as PgProvisioningWorkflowClaimRepository;
    const originalClaim = base.claim.bind(base);
    workflows.claim = async (...args: Parameters<PgProvisioningWorkflowClaimRepository['claim']>) => {
      const claim = await originalClaim(...args);
      if (claim.status === 'CLAIMED') {
        await fixture.pool.query(scope === 'target'
          ? "UPDATE foundation.tenant SET local_state='ARCHIVED' WHERE id=$1"
          : "UPDATE foundation.tenant SET local_state='INACTIVE' WHERE id=$1", [scope === 'target' ? s.tenantId : parentId]);
      }
      return claim;
    };
    let providerCalls = 0;
    const invokeProvider = async (): Promise<never> => { providerCalls++; throw new Error('provider invoked'); };
    const runner = new ProvisioningWorkflowRunner({
      workflows,
      resources: { createResource:invokeProvider,reconcileCreate:invokeProvider,adoptExisting:invokeProvider,
        applyApprovedMigrations:invokeProvider,verifyResource:invokeProvider },
      completion: { async complete() { throw new Error('completion invoked'); } },
      leaseMs: 30_000,
    });
    await assert.rejects(runner.runNext(s.actor,s.workflowId,`state-race-${scope}`),
      (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
    assert.equal(providerCalls,0,`${scope} lifecycle changes after claim must stop provider execution`);
  }
});

test('active descendant provisioning prevents ancestor lifecycle state changes', async () => {
  const s = await setupHandoff({ state: 'RUNNING', lease: 'active' });
  const parentId = `provision-parent-${randomUUID().replaceAll('-','').slice(0,16)}`;
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'parent','ACTIVE','READY','SHARED',1)",[parentId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($1,$2,1)',[parentId,s.tenantId]);
  await fixture.pool.query('UPDATE foundation.tenant SET parent_id=$1 WHERE id=$2',[parentId,s.tenantId]);

  await assert.rejects(new PgUnitOfWork(fixture.pool).tenantLifecycleTransaction(tx =>
    tx.lifecycle.assertStateChangeAllowed(parentId)),
  (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
});

test('crash after provider effect resumes from durable ledger without duplicate create', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let creates = 0;
  let lookups = 0;
  const service = workflowService(provisioningProvider({
    async create() { creates++; return { status: 'UNKNOWN' }; },
    async lookup() { lookups++; return { status: 'CONFIRMED', resourceRef: 'database-created', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'runtime-secret' as OpaqueSecretRef }; },
  }));
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'crashed-worker'), { status: 'UNKNOWN', step: 'CREATE' });
  const before = await fixture.pool.query<{ status: string; operation_key: string }>(
    'SELECT status,operation_key FROM foundation.provisioning_resource WHERE workflow_id=$1', [s.workflowId]);
  assert.deepEqual(before.rows.map(row => row.status), ['CREATE_UNKNOWN']);
  await fixture.pool.query("UPDATE foundation.workflow SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [s.workflowId]);
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'replacement-worker'), { status: 'STEP_COMPLETED', step: 'CREATE' });
  const after = await fixture.pool.query<{ status: string; operation_key: string }>(
    'SELECT status,operation_key FROM foundation.provisioning_resource WHERE workflow_id=$1', [s.workflowId]);
  assert.equal(creates, 1);
  assert.equal(lookups, 1);
  assert.equal(after.rows[0]?.status, 'RESOURCE_CONFIRMED');
  assert.equal(after.rows[0]?.operation_key, before.rows[0]?.operation_key);
  assert.equal((await fixture.pool.query('SELECT step FROM foundation.workflow WHERE id=$1', [s.workflowId])).rows[0]?.step, 'MIGRATE');
});

test('confirmed CREATE, MIGRATE and VERIFY results recover after checkpoint crashes without repeating provider effects', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let creates = 0;
  let migrations = 0;
  let verifications = 0;
  const trigger = `fail_checkpoint_${randomUUID().replaceAll('-', '')}`;
  const fn = `${trigger}_fn`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${fn}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN IF NEW.step IS DISTINCT FROM OLD.step THEN RAISE EXCEPTION 'injected checkpoint crash' USING ERRCODE='P0001'; END IF; RETURN NEW; END
    $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON foundation.workflow FOR EACH ROW EXECUTE FUNCTION foundation.${fn}()`);
  const service = workflowService(provisioningProvider({
    async create() { creates++; return { status: 'CONFIRMED', resourceRef: 'created-db', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'runtime-secret' as OpaqueSecretRef }; },
    async applyApprovedMigrations() { migrations++; return { status: 'CONFIRMED', receiptRef: 'migration-receipt' }; },
    async verify() { verifications++; return { status: 'CONFIRMED', receiptRef: 'verify-receipt' }; },
  }));

  try {
    for (const [step, status, count] of [
      ['CREATE', 'RESOURCE_CONFIRMED', 1], ['MIGRATE', 'MIGRATED', 2], ['VERIFY', 'VERIFIED', 3],
    ] as const) {
      await assert.rejects(service.runNext(s.actor, s.workflowId, 'checkpoint-worker'), /injected checkpoint crash/);
      assert.equal((await fixture.pool.query('SELECT status FROM foundation.provisioning_resource WHERE workflow_id=$1 ORDER BY sequence DESC LIMIT 1', [s.workflowId])).rows[0]?.status, status);
      assert.equal((await fixture.pool.query('SELECT step FROM foundation.workflow WHERE id=$1', [s.workflowId])).rows[0]?.step, step);
      await fixture.pool.query(`ALTER TABLE foundation.workflow DISABLE TRIGGER ${trigger}`);
      assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'checkpoint-worker'), { status: 'STEP_COMPLETED', step });
      await fixture.pool.query(`ALTER TABLE foundation.workflow ENABLE TRIGGER ${trigger}`);
      assert.deepEqual([creates, migrations, verifications], [count >= 1 ? 1 : 0, count >= 2 ? 1 : 0, count >= 3 ? 1 : 0]);
    }
    assert.equal((await fixture.pool.query('SELECT step FROM foundation.workflow WHERE id=$1', [s.workflowId])).rows[0]?.step, 'COMPLETE');
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${trigger} ON foundation.workflow`);
    await fixture.pool.query(`DROP FUNCTION foundation.${fn}()`);
  }
});

test('MIGRATE UNKNOWN resumes the pinned migration with the same operation key', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let migrationCalls = 0;
  const operationKeys: string[] = [];
  const service = workflowService(provisioningProvider({
    async applyApprovedMigrations(input) {
      migrationCalls++;
      operationKeys.push(input.operationKey);
      return migrationCalls === 1 ? { status: 'UNKNOWN' } : { status: 'CONFIRMED', receiptRef: 'migration-reconciled' };
    },
  }));
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'migration-worker'), { status: 'STEP_COMPLETED', step: 'CREATE' });
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'migration-worker'), { status: 'UNKNOWN', step: 'MIGRATE' });
  await fixture.pool.query("UPDATE foundation.workflow SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [s.workflowId]);
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'migration-replacement'), { status: 'STEP_COMPLETED', step: 'MIGRATE' });
  assert.equal(migrationCalls, 2);
  assert.equal(operationKeys[0], operationKeys[1]);
  assert.equal(operationKeys[0]?.includes('p1:migrate:a1'), true);
  assert.equal((await fixture.pool.query('SELECT migration_policy_id FROM foundation.provisioning_plan WHERE tenant_id=$1', [s.tenantId])).rows[0]?.migration_policy_id, 'schema-v1');
  assert.equal((await fixture.pool.query('SELECT status FROM foundation.provisioning_resource WHERE workflow_id=$1 ORDER BY sequence DESC LIMIT 1', [s.workflowId])).rows[0]?.status, 'MIGRATED');
});

test('ADOPT UNKNOWN remains blocked without replaying provider or appending another intent', async () => {
  const s = await setupHandoff({ state: 'PENDING', targetKind: 'ADOPT_EXISTING' });
  let adoptCalls = 0;
  const operationKeys: string[] = [];
  const service = workflowService(provisioningProvider({ async adopt(input) {
    adoptCalls++;
    operationKeys.push(input.operationKey);
    return { status: 'UNKNOWN' };
  } }));

  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'adoption-worker'), { status: 'UNKNOWN', step: 'ADOPT' });
  await fixture.pool.query("UPDATE foundation.workflow SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [s.workflowId]);
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'adoption-replacement'), { status: 'UNKNOWN', step: 'ADOPT' });

  assert.equal(adoptCalls, 1);
  assert.equal(operationKeys.length, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.provisioning_resource WHERE workflow_id=$1', [s.workflowId])).rows[0]?.count, 1);
  assert.deepEqual((await fixture.pool.query('SELECT status,operation_key FROM foundation.provisioning_resource WHERE workflow_id=$1', [s.workflowId])).rows,
    [{ status: 'UNKNOWN', operation_key: operationKeys[0] }]);
  assert.equal((await fixture.pool.query('SELECT step FROM foundation.workflow WHERE id=$1', [s.workflowId])).rows[0]?.step, 'ADOPT');
});

test('VERIFY UNKNOWN resumes as a read-only retry with the same operation key', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let verifyCalls = 0;
  const operationKeys: string[] = [];
  const service = workflowService(provisioningProvider({
    async verify(input) {
      verifyCalls++;
      operationKeys.push(input.operationKey);
      return verifyCalls === 1 ? { status: 'UNKNOWN' } : { status: 'CONFIRMED', receiptRef: 'verify-reconciled' };
    },
  }));
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'verify-worker'), { status: 'STEP_COMPLETED', step: 'CREATE' });
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'verify-worker'), { status: 'STEP_COMPLETED', step: 'MIGRATE' });
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'verify-worker'), { status: 'UNKNOWN', step: 'VERIFY' });
  await fixture.pool.query("UPDATE foundation.workflow SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [s.workflowId]);
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'verify-replacement'), { status: 'STEP_COMPLETED', step: 'VERIFY' });
  assert.equal(verifyCalls, 2);
  assert.equal(operationKeys[0], operationKeys[1]);
  assert.equal((await fixture.pool.query('SELECT status FROM foundation.provisioning_resource WHERE workflow_id=$1 ORDER BY sequence DESC LIMIT 1', [s.workflowId])).rows[0]?.status, 'VERIFIED');
});

test('stale worker result cannot persist after takeover', async () => {
  const s = await setupHandoff({ state: 'PENDING' });
  let resolveCreate!: (value: { status: 'CONFIRMED'; resourceRef: string; ownership: 'CREATED_BY_JOB'; runtimeSecretRef: OpaqueSecretRef }) => void;
  let providerStarted!: () => void;
  const started = new Promise<void>(resolve => { providerStarted = resolve; });
  const delayedProvider = provisioningProvider({ async create() {
    providerStarted();
    return await new Promise(resolve => { resolveCreate = resolve; });
  } });
  const service = workflowService(delayedProvider);
  const staleRun = service.runNext(s.actor, s.workflowId, 'stale-worker');
  await started;
  const old = await fixture.pool.query<{ attempt: number; owner: string }>('SELECT attempt,owner FROM foundation.workflow WHERE id=$1', [s.workflowId]);
  await fixture.pool.query("UPDATE foundation.workflow SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [s.workflowId]);
  assert.deepEqual(await service.runNext(s.actor, s.workflowId, 'replacement-worker'), { status: 'UNKNOWN', step: 'CREATE' });
  resolveCreate({ status: 'CONFIRMED', resourceRef: 'database-created', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'runtime-secret' as OpaqueSecretRef });
  await assert.rejects(staleRun, (error: unknown) => error instanceof TenantError && error.code === 'LEASE_LOST');
  const row = await fixture.pool.query<{ status: string; attempt: number; owner: string }>(
    `SELECT r.status,w.attempt,w.owner FROM foundation.provisioning_resource r JOIN foundation.workflow w ON w.id=r.workflow_id WHERE r.workflow_id=$1`, [s.workflowId]);
  assert.equal(row.rows[0]?.status, 'CREATE_UNKNOWN');
  assert.equal(row.rows[0]?.attempt, (old.rows[0]?.attempt ?? 0) + 1);
  assert.equal(row.rows[0]?.owner, 'replacement-worker');
});
