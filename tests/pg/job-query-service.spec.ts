import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { createTenantJobApiHandlers, PgSessionIdentityAdapter, PgTenantJobQueryService } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

async function createReader(tenantId: string) {
  const suffix = randomUUID().replaceAll('-', '');
  const subjectId = `job-reader-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'job tenant','ACTIVE','READY','SHARED',1)`, [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:read'],false,'ACTIVE',1)`, [`job-admin-${suffix}`,subjectId,tenantId]);
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)", [tenantId,subjectId]);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity,{ async assertCanSelect() {} }).create(credential,tenantId);
  return { actor, subjectId, reader: new PgTenantJobQueryService(fixture.pool) };
}

test('job API reads a tenant-authorized workflow snapshot and its original request id', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `job-tenant-${suffix}`;
  const jobId = randomUUID();
  const { actor, reader } = await createReader(tenantId);
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,request_id)
    VALUES($1,$2,'TENANT_PURGE','RUNNING','DATA_CLEANUP',2,$3)`, [jobId,tenantId,`original-request-${suffix}`]);

  const job = await reader.get(actor,jobId);
  assert.deepEqual(job,{ id:jobId,state:'RUNNING',version:1,requestId:`original-request-${suffix}`,attempt:2,step:'DATA_CLEANUP',type:'TENANT_PURGE',tenantId });
  const response = await createTenantJobApiHandlers(reader).get_api_v1_jobs_jobId_({
    operationId:'get_api_v1_jobs_jobId_',actor,requestId:`read-request-${suffix}`,path:{jobId},query:{},
  });
  assert.equal(response.status,200);
  assert.deepEqual(response.body,job);

  await fixture.pool.query("UPDATE foundation.workflow SET state='COMPLETE',step='COMPLETE' WHERE id=$1", [jobId]);
  const completed = await reader.get(actor,jobId);
  assert.equal(completed.state,'COMPLETED');
  assert.equal(completed.version,2);
  assert.equal(completed.requestId,`original-request-${suffix}`);
});

test('migration 043 backfills historical workflow request ids and versions for job reads', async () => {
  const legacy=await createPgFixture('043-job-query-snapshot.sql');
  try {
    const suffix=randomUUID().replaceAll('-','');
    const tenantId=`legacy-job-tenant-${suffix}`;
    const subjectId=`legacy-job-reader-${suffix}`;
    const jobId=randomUUID();
    const identity=new PgSessionIdentityAdapter(legacy.pool);
    await identity.registerSubject(subjectId);
    await legacy.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES($1,'legacy job tenant','ACTIVE','READY','SHARED',1)`,[tenantId]);
    await legacy.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantId]);
    await legacy.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
      VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:read'],false,'ACTIVE',1)`,[`legacy-job-admin-${suffix}`,subjectId,tenantId]);
    await legacy.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)",[tenantId,subjectId]);
    const credential=await identity.issueSession(subjectId,60_000);
    const actor=await new TenantContextFactory(identity,{async assertCanSelect(){}}).create(credential,tenantId);
    await legacy.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt)
      VALUES($1,$2,'TEST_JOB','RUNNING','VERIFY',1)`,[jobId,tenantId]);
    await legacy.pool.query(`INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at)
      VALUES($1,$2,1,$3,'tenant.provision.request',$4,clock_timestamp())`,[randomUUID(),jobId,subjectId,`legacy-request-${suffix}`]);
    await legacy.pool.query(readFileSync('packages/tenant-postgres/migrations/043-job-query-snapshot.sql','utf8'));

    const reader=new PgTenantJobQueryService(legacy.pool);
    assert.deepEqual(await reader.get(actor,jobId),{id:jobId,state:'RUNNING',version:1,requestId:`legacy-request-${suffix}`,
      attempt:1,step:'VERIFY',type:'TEST_JOB',tenantId});
    await legacy.pool.query("UPDATE foundation.workflow SET state='COMPLETE',step='COMPLETE' WHERE id=$1",[jobId]);
    const completed=await reader.get(actor,jobId);
    assert.equal(completed.state,'COMPLETED');
    assert.equal(completed.version,2);
    assert.equal(completed.requestId,`legacy-request-${suffix}`);
  } finally {
    await legacy.close();
  }
});

test('job query rejects unknown jobs and enforces the tenant read grant', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `job-tenant-${suffix}`;
  const otherTenantId = `job-other-${suffix}`;
  const jobId = randomUUID();
  const ownJobId = randomUUID();
  const { actor, subjectId, reader } = await createReader(tenantId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'other job tenant','ACTIVE','READY','SHARED',1)`, [otherTenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [otherTenantId]);
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,request_id)
    VALUES($1,$2,'TENANT_PURGE','PENDING','CHECK_CHILDREN',0,$3)`, [jobId,otherTenantId,`other-request-${suffix}`]);
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,request_id)
    VALUES($1,$2,'TENANT_PURGE','PENDING','CHECK_CHILDREN',0,$3)`, [ownJobId,tenantId,`own-request-${suffix}`]);
  await assert.rejects(reader.get(actor,randomUUID()), /NOT_FOUND/);
  await assert.rejects(reader.get(actor,jobId), /FORBIDDEN/);
  assert.equal((await reader.get(actor,ownJobId)).tenantId,tenantId);
  await fixture.pool.query("UPDATE foundation.administrator SET state='REVOKED',version=version+1 WHERE subject_id=$1 AND scope_tenant_id=$2",[subjectId,tenantId]);
  await assert.rejects(reader.get(actor,ownJobId),/FORBIDDEN/);
});

test('job query derives a grant intent tenant from its target and rejects cross-tenant disclosure', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantA = `job-grant-a-${suffix}`;
  const tenantB = `job-grant-b-${suffix}`;
  const workflowId = randomUUID();
  const intentId = randomUUID();
  const grantId = `job-cross-tenant-grant-${suffix}`;
  const { actor, subjectId, reader } = await createReader(tenantA);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'grant job tenant B','ACTIVE','READY','SHARED',1)`,[tenantB]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)',[tenantB]);
  await fixture.pool.query(`INSERT INTO foundation.workflow(id,tenant_id,type,state,step,attempt,request_id)
    VALUES($1,$2,'TENANT_PURGE','RUNNING','DATA_CLEANUP',1,$3)`,[workflowId,tenantA,`workflow-a-${suffix}`]);
  await fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
    valid_from,expires_at,state,version,issued_by)
    VALUES($1,$2,$3,'reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$4)`,
  [grantId,subjectId,tenantB,subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.security_intent(id,kind,target_id,expected_version,request_id,
    actor_subject_id,actor_session_ref,state) VALUES($1,'GRANT',$2,1,$3,$4,$5,'PENDING')`,
  [intentId,grantId,`grant-intent-b-${suffix}`,subjectId,actor.sessionRef]);

  assert.equal((await reader.get(actor,workflowId)).tenantId,tenantA);
  await assert.rejects(reader.get(actor,intentId),/FORBIDDEN/);
});

test('tenant job reader intentionally hides SUBJECT and SESSION security intents without tenant scope', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `job-no-scope-${suffix}`;
  const { actor, reader } = await createReader(tenantId);
  const subjectIntentId = randomUUID();
  const sessionIntentId = randomUUID();
  await fixture.pool.query(`INSERT INTO foundation.security_intent(id,kind,target_id,expected_version,request_id,
    actor_subject_id,actor_session_ref,state) VALUES
    ($1,'SUBJECT',$3,1,$4,$5,$6,'PENDING'),($2,'SESSION',$7,1,$8,$5,$6,'PENDING')`,
  [subjectIntentId,sessionIntentId,actor.subjectId,`subject-job-${suffix}`,actor.subjectId,actor.sessionRef,
    actor.sessionRef,`session-job-${suffix}`]);

  await assert.rejects(reader.get(actor,subjectIntentId), /NOT_FOUND/);
  await assert.rejects(reader.get(actor,sessionIntentId), /NOT_FOUND/);
});

test('job query projects membership security intents without exposing unrelated records', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `job-tenant-${suffix}`;
  const jobId = randomUUID();
  const { actor, subjectId, reader } = await createReader(tenantId);
  await fixture.pool.query(`INSERT INTO foundation.security_intent(id,kind,target_id,subject_id,expected_version,request_id,
    actor_subject_id,actor_session_ref,state) VALUES($1,'MEMBERSHIP',$2,$3,1,$4,$3,$5,'BLOCKED_AUTH')`,
  [jobId,tenantId,subjectId,`membership-original-request-${suffix}`,actor.sessionRef]);

  const job = await reader.get(actor,jobId);
  assert.equal(job.id,jobId);
  assert.equal(job.state,'BLOCKED_AUTH');
  assert.equal(job.requestId,`membership-original-request-${suffix}`);
  assert.equal(job.type,'MEMBERSHIP_REVOKE');
  assert.equal(job.step,'WAIT_FOR_PERMIT_DRAIN');
  assert.equal(job.tenantId,tenantId);
  assert.equal('targetId' in job,false);
});

test('job query projects a durable tenant move intent with its execution request id', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const parentId = `job-move-parent-${suffix}`;
  const targetParentId = `job-move-target-${suffix}`;
  const sourceId = `job-move-source-${suffix}`;
  const intentId = randomUUID();
  const planHash = randomUUID().replaceAll('-', '').padEnd(64,'f');
  const { actor, reader } = await createReader(parentId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'move target','ACTIVE','READY','SHARED',1)`, [targetParentId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [targetParentId]);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,$2,'move source','ACTIVE','READY','SHARED',1)`, [sourceId,parentId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($2,$1,1)', [sourceId,parentId]);
  const client = await fixture.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO foundation.security_intent(id,kind,operation,target_id,expected_version,
    actor_subject_id,actor_session_ref,state) VALUES($1,'TENANT','SUBTREE_MOVE',$2,1,$3,$4,'PENDING')`,
      [intentId,sourceId,actor.subjectId,actor.sessionRef]);
    const tree = await client.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton');
    await client.query(`INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,
    plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta)
    VALUES($1,$2,$3,$4,1,1,$5,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb)`,
      [intentId,parentId,targetParentId,planHash,tree.rows[0]!.version]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await fixture.pool.query(`INSERT INTO foundation.tenant_move_preview(id,source_tenant_id,target_parent_id,
    actor_subject_id,actor_session_ref,preview_key_hash,preview_input_hash,plan_hash,plan_snapshot,grant_summary,
    request_id,expires_at,state,execution_key_hash,execution_input_hash,execution_request_id,intent_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}'::jsonb,'{}'::jsonb,$9,clock_timestamp()+interval '1 minute',
      'PENDING',$10,$11,$12,$13)`,
  [randomUUID(),sourceId,targetParentId,actor.subjectId,actor.sessionRef,'b'.repeat(64),'c'.repeat(64),planHash,
    `preview-request-${suffix}`,'d'.repeat(64),'e'.repeat(64),`move-execution-request-${suffix}`,intentId]);

  const job = await reader.get(actor,intentId);
  assert.deepEqual(job,{id:intentId,state:'PENDING',version:1,requestId:`move-execution-request-${suffix}`,
    step:'SECURITY_DRAIN',type:'TENANT_MOVE',tenantId:sourceId},'job DTO contains only the public result fields');
});
