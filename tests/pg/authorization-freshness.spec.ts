import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantContextFactory, TenantProvisioningWorker } from '@ts-foundation/tenant-runtime-node';
import type { TenantProvisioningWorkerService } from '@ts-foundation/tenant-runtime-node';
import {
  PgAdministratorService, PgBusinessPermitService, PgIdentityAdministrationService,
  PgMembershipService, PgSessionIdentityAdapter, PgTenantAuditQueryService,
} from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('authorization reads observe User, administrator and membership changes across live PG service instances and workers', async () => {
  const suffix = randomUUID().replaceAll('-','');
  const tenantId = `authorization-freshness-${suffix}`;
  const subjects = {
    owner:`owner-${suffix}`,
    member:`member-${suffix}`,
    disabledUser:`disabled-user-${suffix}`,
    scopedAdmin:`scoped-admin-${suffix}`,
  };
  const identityA = new PgSessionIdentityAdapter(fixture.pool);
  const identityB = new PgSessionIdentityAdapter(fixture.pool);
  const contextFactoryA = new TenantContextFactory(identityA,{async assertCanSelect(){}});
  const contextFactoryB = new TenantContextFactory(identityB,{async assertCanSelect(){}});
  const credentials: Record<string,string> = {};
  const actors: Record<string,Awaited<ReturnType<typeof contextFactoryA.create>>> = {};
  for (const [role,subjectId] of Object.entries(subjects)) {
    await identityA.registerSubject(subjectId);
    const token = await identityA.issueSession(subjectId,60_000);
    credentials[role] = token;
    actors[role] = await contextFactoryA.create(token,tenantId);
  }

  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'authorization freshness','ACTIVE','READY','SHARED',1)`,[tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1),
      ($3,$4,'SUBTREE',$5,ARRAY['tenant:audit:read'],false,'ACTIVE',1)`,
  [`authorization-owner-${suffix}`,subjects.owner,`authorization-scoped-${suffix}`,subjects.scopedAdmin,tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.membership(tenant_id,subject_id,state,version)
    VALUES($1,$2,'ACTIVE',1),($1,$3,'ACTIVE',1)`,[tenantId,subjects.member,subjects.disabledUser]);
  await fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
    valid_from,expires_at,state,version,issued_by)
    VALUES($1,$2,$3,'reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',
      clock_timestamp()+interval '1 hour','ACTIVE',1,$4),
      ($5,$6,$3,'reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',
      clock_timestamp()+interval '1 hour','ACTIVE',1,$4)`,
  [`fresh-member-grant-${suffix}`,subjects.member,tenantId,subjects.owner,
    `fresh-disabled-grant-${suffix}`,subjects.disabledUser]);

  const scope = {targetTenantId:tenantId,resource:'reports',action:'read'};
  const warmedPermitA = new PgBusinessPermitService(fixture.pool);
  const warmedPermitB = new PgBusinessPermitService(fixture.pool);
  assert.equal(await warmedPermitA.runAuthorizedOperation(actors.member!,scope,'READ',async()=> 'allowed-before-revocation'),'allowed-before-revocation');
  assert.equal(await warmedPermitB.runAuthorizedOperation(actors.member!,scope,'READ',async()=> 'allowed-before-revocation'),'allowed-before-revocation');

  const membershipChanges = new PgMembershipService(fixture.pool);
  const removed = await membershipChanges.removeMember(actors.owner!,tenantId,subjects.member!,{expectedVersion:1});
  assert.equal(removed.status,'COMPLETE');
  await assert.rejects(warmedPermitB.runAuthorizedOperation(actors.member!,scope,'READ',async()=> 'must-not-read'),{code:'FORBIDDEN'});

  // The actual Node worker builds a fresh trusted actor per attempt; its service path
  // still reaches the PG permit check, so a revoked member cannot run a queued step.
  let taskEffects = 0;
  const workerService: TenantProvisioningWorkerService = {
    async runNext(actor) {
      await warmedPermitB.runAuthorizedOperation(actor,scope,'READ',async()=> {taskEffects++;});
      return {status:'COMPLETE'};
    },
  };
  const worker = new TenantProvisioningWorker({
    async getFreshActor() { return contextFactoryB.create(credentials.member!,tenantId); },
    service:workerService,
    workerId:`freshness-worker-${suffix}`,
  });
  await assert.rejects(worker.runOne(`queued-${suffix}`),{code:'FORBIDDEN'});
  assert.equal(taskEffects,0);

  const auditReaderA = new PgTenantAuditQueryService(fixture.pool);
  const auditReaderB = new PgTenantAuditQueryService(fixture.pool);
  assert.deepEqual((await auditReaderA.list(actors.scopedAdmin!,{tenantId})).items.map(entry=>entry.action),['member.remove']);
  assert.deepEqual((await auditReaderB.list(actors.scopedAdmin!,{tenantId})).items.map(entry=>entry.action),['member.remove']);
  const adminGrant = `authorization-scoped-${suffix}`;
  const revokedAdmin = await new PgAdministratorService(fixture.pool).revokeAdministrator(actors.owner!,adminGrant,
    {tenantId,expectedVersion:1});
  assert.equal(revokedAdmin.state,'REVOKED');
  await assert.rejects(auditReaderB.list(actors.scopedAdmin!,{tenantId}),{code:'FORBIDDEN'});

  // A previously authenticated actor is rejected by another permit service after the
  // identity source increments session_version and disables the subject.
  const userScope = {targetTenantId:tenantId,resource:'reports',action:'read'};
  assert.equal(await warmedPermitA.runAuthorizedOperation(actors.disabledUser!,userScope,'READ',async()=> 'allowed'),'allowed');
  const disabled = await new PgIdentityAdministrationService(fixture.pool).disableSubject(actors.owner!,subjects.disabledUser);
  assert.equal(disabled.status,'COMPLETE');
  const warmedPermitC = new PgBusinessPermitService(fixture.pool);
  await assert.rejects(warmedPermitC.runAuthorizedOperation(actors.disabledUser!,userScope,'READ',async()=> 'must-not-read'),
    {code:'UNAUTHENTICATED'});
  await assert.rejects(identityB.verify(credentials.disabledUser!),/UNAUTHENTICATED/);
});
