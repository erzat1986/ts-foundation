import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SecretIntent } from '@ts-foundation/tenant-core';
import { createPgFixture } from './fixture.js';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/uow.js';
import { PgSecretIntentService } from '../../packages/tenant-postgres/src/secret-intent-service.js';
import { PgSessionIdentityAdapter } from '../../packages/tenant-postgres/src/identity-adapter.js';
import { PgSecretBindingRepository } from '../../packages/tenant-postgres/src/secret-binding-repository.js';
import { PgSecretIntentUnitOfWork } from '../../packages/tenant-postgres/src/secret-intent-unit-of-work.js';
import { TREE_LOCK } from '../../packages/tenant-postgres/src/tree-lock.js';

test('secret intent prepare rejects parseable noncanonical clock values before writes', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES('timestamp-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping
      (id,tenant_id,system_code,external_tenant_id,state,version)
      VALUES('timestamp-map','timestamp-tenant','erp','external-erp','ACTIVE',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping
      (id,tenant_id,system_code,external_tenant_id,state,version)
      VALUES('timestamp-map-noncanonical','timestamp-tenant','crm','external-crm','ACTIVE',1)`);
    const identity = new PgSessionIdentityAdapter(fixture.pool);
    await identity.registerSubject('timestamp-admin');
    const actor = { ...await identity.verify(await identity.issueSession('timestamp-admin', 60_000)), selectedTenantId: 'ignored' };
    await fixture.pool.query(`INSERT INTO foundation.administrator
      (id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
      VALUES('timestamp-permit','timestamp-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)`);
    const canonicalService = new PgSecretIntentService(fixture.pool, { clock: { now: () => '2026-11-18T00:00:00.000Z' } });
    const prepared = await canonicalService.prepare(actor, { owner: { kind: 'THIRD_PARTY_MAPPING', id: 'timestamp-map', slot: 'credential' },
      operation: 'PUT', providerId: 'vault' });
    assert.equal(prepared.createdAt, '2026-11-18T00:00:00.000Z', 'valid fixture reaches durable intent creation');
    const noncanonicalService = new PgSecretIntentService(fixture.pool, { clock: { now: () => '2026-11-18' } });
    await assert.rejects(noncanonicalService.prepare(actor, { owner: { kind: 'THIRD_PARTY_MAPPING', id: 'timestamp-map-noncanonical', slot: 'credential' },
      operation: 'PUT', providerId: 'vault' }), error => {
      assert.match(String(error), /INVALID_INPUT/);
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.stack ?? '', /outbox-event-writer/, 'reject at the application clock boundary, not after attempting an outbox write');
      return true;
    });
    const counts = await fixture.pool.query<{ intents: number; audits: number; outbox: number }>(`SELECT
      (SELECT count(*)::int FROM foundation.secret_intent) intents,
      (SELECT count(*)::int FROM foundation.audit) audits,
      (SELECT count(*)::int FROM foundation.outbox) outbox`);
    assert.deepEqual(counts.rows[0], { intents: 1, audits: 1, outbox: 1 }, 'rejected timestamp adds no partial intent, audit or outbox record');
  } finally { await fixture.close(); }
});

test('config secret owner snapshots and binding writes wait behind an exclusive tenant tree move lock', async () => {
  const fixture = await createPgFixture();
  const blocker = await fixture.pool.connect();
  try {
    await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('secret-lock-tenant',NULL,'secret lock','ACTIVE','READY','SHARED',1)");
    const setup = await fixture.pool.connect();
    try {
      await setup.query('BEGIN');
      await setup.query("SELECT set_config('foundation.config_service_write','on',true)");
      await setup.query("INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES('TENANT:secret-lock-tenant','TENANT','secret-lock-tenant',1)");
      await setup.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES('secret-lock-group','TENANT:secret-lock-tenant',NULL,'GROUP','secrets','a','ACTIVE',1)");
      await setup.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting) VALUES('secret-lock-value','TENANT:secret-lock-tenant','secret-lock-group','VALUE','value','a','ACTIVE',1,'auth','token','{\"mode\":\"SET\",\"value\":\"not-a-secret\"}'::jsonb)");
      await setup.query('COMMIT');
    } catch (error) {
      await setup.query('ROLLBACK');
      throw error;
    } finally { setup.release(); }

    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock($1,$2)', [...TREE_LOCK]);
    const unitOfWork = new PgUnitOfWork(fixture.pool);
    const owner = { kind: 'CONFIG_NODE' as const, id: 'secret-lock-value', slot: 'value' as const };
    const read = unitOfWork.secretIntentTransaction(scope => scope.bindings.getOwnerVersion(owner));
    let finished = false;
    const pending = read.finally(() => { finished = true; });
    let writeFinished = false;
    const pendingWrite = unitOfWork.secretIntentTransaction(async scope => {
      const ownerVersion = await scope.bindings.getOwnerVersion(owner);
      return scope.bindings.set(owner, 'secret-lock-opaque-ref' as never, ownerVersion);
    })
      .finally(() => { writeFinished = true; });
    let isWaiting = false;
    for (let attempt = 0; attempt < 100 && !isWaiting; attempt += 1) {
      const waiters = await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock_shared%'`);
      isWaiting = Number(waiters.rows[0]?.count) > 0;
      if (!isWaiting) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(isWaiting, true, 'secret owner snapshot waits on the tree lock instead of racing a move');
    assert.equal(finished, false);
    assert.equal(writeFinished, false, 'secret binding mutation waits on the same tree lock');
    await blocker.query('COMMIT');
    const observedOwnerVersion = await pending;
    // Both waiters hold a shared tree lock after release; PostgreSQL does not promise which
    // waiter acquires the owner row first, so the read may see the old or committed new version.
    assert.ok(observedOwnerVersion === 1 || observedOwnerVersion === 2);
    assert.equal(await pendingWrite, 2);
    const updatedOwner = (await fixture.pool.query<{version:string|number;secret_configured:boolean}>(
      'SELECT version,secret_configured FROM foundation.config_node WHERE id=$1', ['secret-lock-value'])).rows[0];
    assert.equal(Number(updatedOwner?.version), 2);
    assert.equal(updatedOwner?.secret_configured, true);
    assert.equal((await fixture.pool.query('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1', ['secret-lock-value'])).rows[0]?.secret_ref,
      'secret-lock-opaque-ref');
  } finally {
    try { await blocker.query('ROLLBACK'); } catch { /* COMMIT may already have released the lock. */ }
    blocker.release();
    await fixture.close();
  }
});

test('secret intent persistence enforces opaque references, actor binding and one pending intent per owner slot', async () => {
  const fixture = await createPgFixture();
  try {
    const columns = await fixture.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_schema='foundation' AND table_name='secret_intent'`);
    const names = new Set(columns.rows.map(row => row.column_name));
    assert.ok(names.has('resume_state'));
    assert.ok(names.has('actor_subject_id'));
    assert.ok(names.has('actor_session_ref'));
    assert.ok(names.has('old_secret_ref'));
    assert.ok(names.has('new_secret_ref'));
    for (const forbidden of ['secret', 'secret_value', 'ciphertext', 'secret_hash']) assert.ok(!names.has(forbidden));

    const row = ['intent-one', 'THIRD_PARTY_MAPPING', 'mapping-a', 'credential', 'PUT', 1, 'subject-a', 'session-a', 'provider-a', 'write-a', 'delete-a', 'PREPARED', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'];
    await fixture.pool.query(`INSERT INTO foundation.secret_intent(id,owner_kind,owner_id,owner_slot,operation,expected_owner_version,actor_subject_id,actor_session_ref,provider_id,write_key,delete_key,state,version,created_at,updated_at) VALUES(${row.map((_, index) => `$${index + 1}`).join(',')})`, row);
    const duplicate = [...row]; duplicate[0] = 'intent-two'; duplicate[9] = 'write-two'; duplicate[10] = 'delete-two';
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.secret_intent(id,owner_kind,owner_id,owner_slot,operation,expected_owner_version,actor_subject_id,actor_session_ref,provider_id,write_key,delete_key,state,version,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, duplicate));
    await fixture.pool.query("UPDATE foundation.secret_intent SET state='COMPLETE',version=version+1 WHERE id='intent-one'");
    await fixture.pool.query(`INSERT INTO foundation.secret_intent(id,owner_kind,owner_id,owner_slot,operation,expected_owner_version,actor_subject_id,actor_session_ref,provider_id,write_key,delete_key,state,version,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, duplicate);
  } finally { await fixture.close(); }
});

test('secret intent repository supports exact reads and optimistic CAS inside its fixed transaction scope', async () => {
  const fixture = await createPgFixture();
  try {
    const uow = new PgSecretIntentUnitOfWork(new PgUnitOfWork(fixture.pool));
    const restarted = new PgSecretIntentUnitOfWork(new PgUnitOfWork(fixture.pool));
    const intent: SecretIntent = {
      id:'intent-cas',owner:{kind:'DATASOURCE_SOURCE',id:'source-1',slot:'password'},operation:'PUT',expectedOwnerVersion:2,
      actor:{subjectId:'secret-admin',sessionRef:'session-ref'},providerId:'vault-a',writeKey:'write-cas',deleteKey:'delete-cas',
      oldSecretRef:null,newSecretRef:null,writeReceiptRef:null,deleteReceiptRef:null,cleanupTarget:null,state:'PREPARED',resumeState:null,version:1,
      createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z',
    };
    await uow.transaction(async scope => scope.intents.create(intent));
    assert.deepEqual(await restarted.transaction(scope => scope.intents.get(intent.id)), intent);
    const changed:SecretIntent={...intent,state:'WRITE_UNKNOWN',version:2,updatedAt:'2026-01-01T00:00:01.000Z'};
    await uow.transaction(scope=>scope.intents.compareAndSet(changed,1));
    assert.equal((await uow.transaction(scope=>scope.intents.findPending(intent.owner)))?.state,'WRITE_UNKNOWN');
    await assert.rejects(uow.transaction(scope=>scope.intents.compareAndSet({...changed,state:'STORED',version:3},1)),/VERSION_CONFLICT/);
    await assert.rejects(fixture.pool.query("UPDATE foundation.secret_intent SET actor_subject_id='other-subject',version=version+1 WHERE id='intent-cas'"));
    await assert.rejects(fixture.pool.query("UPDATE foundation.secret_intent SET version=version+2 WHERE id='intent-cas'"));
    await assert.rejects(uow.transaction(async scope=>{
      const current=await scope.intents.get(intent.id); assert.ok(current);
      await scope.appendAudit({eventId:'secret-audit-fail',aggregateId:'secret-intent:intent-cas',aggregateVersion:2,actorId:'secret-admin',action:'secret-intent.write-start',requestId:'req',occurredAt:'2026-01-01T00:00:01.000Z'});
      await scope.appendOutbox({eventId:'secret-audit-fail',aggregateId:'secret-intent:intent-cas',aggregateVersion:2,type:'secret-intent.write-start',
        payload:{intentId:'intent-cas',ownerKind:'DATASOURCE_SOURCE',ownerId:'source-1',slot:'password',state:'WRITE_UNKNOWN',ownerVersion:2},occurredAt:'2026-01-01T00:00:01.000Z'});
      await scope.intents.compareAndSet({...current,state:'STORED',version:3,updatedAt:'2026-01-01T00:00:02.000Z'},2);
      throw new Error('rollback-secret-transition');
    }),/rollback-secret-transition/);
    assert.equal((await uow.transaction(scope=>scope.intents.get(intent.id)))?.state,'WRITE_UNKNOWN');
    const malformedRef = { ...intent, id:'bad-intent-ref', owner:{...intent.owner,slot:'bad-ref'}, writeKey:'bad-ref-write', deleteKey:'bad-ref-delete', writeReceiptRef:' padded-ref ' as never };
    const malformedState = { ...intent, id:'bad-intent-state', owner:{...intent.owner,slot:'bad-state'}, writeKey:'bad-state-write', deleteKey:'bad-state-delete', state:'STORE_DELETED' as const };
    const missingStoredReference = { ...intent, id:'missing-stored-ref', owner:{...intent.owner,slot:'missing-stored-ref'},
      writeKey:'missing-stored-ref-write',deleteKey:'missing-stored-ref-delete',state:'STORED' as const };
    for (const malformed of [malformedRef, malformedState, missingStoredReference]) {
      await uow.transaction(scope => scope.intents.create(malformed));
      await assert.rejects(restarted.transaction(scope => scope.intents.get(malformed.id)), /INVALID_TREE/);
    }
    await fixture.pool.query("UPDATE foundation.secret_intent SET updated_at='infinity',version=version+1 WHERE id=$1", [intent.id]);
    await assert.rejects(restarted.transaction(scope => scope.intents.get(intent.id)), /INVALID_TREE/);
  } finally { await fixture.close(); }
});

test('secret binding changes are version-checked and committed with their owner row', async () => {
  const fixture = await createPgFixture();
  try {
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('secret-owner-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('secret-owner-map','secret-owner-tenant','erp','secret-owner-map-external','ACTIVE',1)`);
    await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','secret-owner-map','credential','vault-ref-opaque',1)`);
    const row=await fixture.pool.query<{version:number}>('SELECT version FROM foundation.third_party_tenant_mapping WHERE id=$1',['secret-owner-map']);
    assert.equal(row.rows[0]?.version,2);
    await assert.rejects(fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','secret-owner-map','refresh','another-ref',1)`));
    const binding=await fixture.pool.query<{secret_ref:string}>('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1',['secret-owner-map']);
    assert.deepEqual(binding.rows.map(x=>x.secret_ref),['vault-ref-opaque']);
    await assert.rejects(fixture.pool.query('DELETE FROM foundation.third_party_tenant_mapping WHERE id=$1',['secret-owner-map']),{code:'23503'});
    await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,parent_id,node_type,name,order_key,state,version,adapter_type,secret_configured) VALUES('DATASOURCE','secret-owner-source',NULL,'SOURCE','source','1','ACTIVE',1,'postgres',false)`);
    await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('DATASOURCE_SOURCE','secret-owner-source','username','opaque-user',1)`);
    await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('DATASOURCE_SOURCE','secret-owner-source','password','opaque-password',2)`);
    await assert.rejects(fixture.pool.query("DELETE FROM foundation.registry_node WHERE category='DATASOURCE' AND id=$1",['secret-owner-source']),{code:'23503'});
    const slotVersions = async () => (await fixture.pool.query(
      "SELECT owner_version::int AS version FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id='secret-owner-source' ORDER BY owner_slot",
    )).rows.map(row => row.version as number);
    assert.deepEqual(await slotVersions(), [3, 3]);
    await fixture.pool.query("UPDATE foundation.secret_binding SET secret_ref='opaque-password-new' WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id='secret-owner-source' AND owner_slot='password'");
    assert.deepEqual(await slotVersions(), [4, 4]);
    await fixture.pool.query(`DELETE FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id='secret-owner-source' AND owner_slot='username'`);
    assert.deepEqual(await slotVersions(), [5]);
    let source=await fixture.pool.query<{version:number|string;secret_configured:boolean}>('SELECT version,secret_configured FROM foundation.registry_node WHERE id=$1',['secret-owner-source']);
    assert.deepEqual({version:Number(source.rows[0]?.version),secret_configured:source.rows[0]?.secret_configured},{version:5,secret_configured:true});
    await fixture.pool.query(`DELETE FROM foundation.secret_binding WHERE owner_kind='DATASOURCE_SOURCE' AND owner_id='secret-owner-source' AND owner_slot='password'`);
    source=await fixture.pool.query('SELECT version,secret_configured FROM foundation.registry_node WHERE id=$1',['secret-owner-source']);
    assert.deepEqual({version:Number(source.rows[0]?.version),secret_configured:source.rows[0]?.secret_configured},{version:6,secret_configured:false});
  } finally { await fixture.close(); }
});

test('config value owner cannot be deleted while its secret binding remains', async () => {
  const fixture = await createPgFixture();
  const setup = await fixture.pool.connect();
  try {
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version)
      VALUES('secret-config-delete-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await setup.query('BEGIN');
    await setup.query("SELECT set_config('foundation.config_service_write','on',true)");
    await setup.query("INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES('TENANT:secret-config-delete-tenant','TENANT','secret-config-delete-tenant',1)");
    await setup.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version)
      VALUES('secret-config-delete-group','TENANT:secret-config-delete-tenant',NULL,'GROUP','secrets','a','ACTIVE',1)`);
    await setup.query(`INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting)
      VALUES('secret-config-delete-value','TENANT:secret-config-delete-tenant','secret-config-delete-group','VALUE','token','a','ACTIVE',1,'auth','token','{"mode":"SET","value":null}'::jsonb)`);
    await setup.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
      VALUES('CONFIG_NODE','secret-config-delete-value','value','opaque-config-secret-ref',1)`);
    await setup.query('COMMIT');

    await assert.rejects(fixture.pool.query('DELETE FROM foundation.config_node WHERE id=$1', ['secret-config-delete-value']), { code: '23503' });
    assert.equal((await fixture.pool.query("SELECT secret_ref FROM foundation.secret_binding WHERE owner_kind='CONFIG_NODE' AND owner_id=$1",
      ['secret-config-delete-value'])).rows[0]?.secret_ref, 'opaque-config-secret-ref', 'blocked owner deletion retains the binding');
  } catch (error) {
    try { await setup.query('ROLLBACK'); } catch { /* COMMIT may already have released the transaction. */ }
    throw error;
  } finally {
    setup.release();
    await fixture.close();
  }
});

test('secret binding repository can atomically update references and intent state', async () => {
  const fixture=await createPgFixture();
  try {
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('binding-tx-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('binding-tx-map','binding-tx-tenant','erp','binding-tx-map-external','ACTIVE',1)`);
    const uow=new PgSecretIntentUnitOfWork(new PgUnitOfWork(fixture.pool));
    const intent:SecretIntent={id:'binding-tx-intent',owner:{kind:'THIRD_PARTY_MAPPING',id:'binding-tx-map',slot:'credential'},operation:'PUT',expectedOwnerVersion:1,
      actor:{subjectId:'binding-admin',sessionRef:'binding-session'},providerId:'vault',writeKey:'binding-write',deleteKey:'binding-delete',oldSecretRef:null,newSecretRef:'opaque-ref' as SecretIntent['newSecretRef'],
      writeReceiptRef:null,deleteReceiptRef:null,cleanupTarget:null,state:'STORED',resumeState:null,version:1,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
    await uow.transaction(async scope=>{await scope.intents.create(intent);await scope.bindings.set(intent.owner,intent.newSecretRef!,1);await scope.intents.compareAndSet({...intent,state:'DB_COMMITTED',version:2,updatedAt:'2026-01-01T00:00:01Z'},1);});
    assert.equal((await uow.transaction(scope=>scope.bindings.get(intent.owner)))?.ownerVersion,2);
    assert.equal((await uow.transaction(scope=>scope.intents.get(intent.id)))?.state,'DB_COMMITTED');
    const rolledBack:SecretIntent={...intent,id:'binding-tx-rollback',owner:{...intent.owner,slot:'rollback'},writeKey:'rollback-write',deleteKey:'rollback-delete'};
    await assert.rejects(uow.transaction(async scope=>{await scope.intents.create(rolledBack);await scope.bindings.set(rolledBack.owner,'another-ref' as NonNullable<SecretIntent['newSecretRef']>,2);throw new Error('force-rollback');}),/force-rollback/);
    assert.equal(await uow.transaction(scope=>scope.intents.get(rolledBack.id)),null);
    assert.equal(await uow.transaction(scope=>scope.bindings.get(rolledBack.owner)),null);
  } finally {await fixture.close();}
});

test('fixed secret intent facade revalidates actor, authorizes, and atomically records a prepared intent',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('facade-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('facade-map','facade-tenant','erp','facade-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('secret-facade-admin');
    const token=await identity.issueSession('secret-facade-admin',60_000);const actor={...await identity.verify(token),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('secret-facade-permit','secret-facade-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'}});
    const boundary = 'x'.repeat(128);
    let ownerGetterCalled = false;
    const accessorOwner = {kind:'THIRD_PARTY_MAPPING' as const, slot:'credential',
      get id() { ownerGetterCalled = true; return 'facade-map'; }};
    await assert.rejects(service.prepare(actor,{owner:accessorOwner,operation:'PUT',providerId:'vault-a'}), /INVALID_INPUT/);
    assert.equal(ownerGetterCalled,false);
    const overflow = boundary + 'x';
    const owner = {kind:'THIRD_PARTY_MAPPING', id:'facade-map', slot:boundary} as const;
    for (const command of [
      {owner:{...owner,id:overflow},operation:'PUT',providerId:boundary},
      {owner:{...owner,slot:overflow},operation:'PUT',providerId:boundary},
      {owner,operation:'PUT',providerId:overflow},
    ] as const) await assert.rejects(service.prepare(actor,command), /INVALID_INPUT/);
    assert.equal((await service.prepare(actor,{owner,operation:'PUT',providerId:boundary})).state,'PREPARED');
    const requests=await Promise.allSettled([
      service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'facade-map',slot:'credential'},operation:'PUT',providerId:'vault-a'}),
      service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'facade-map',slot:'credential'},operation:'PUT',providerId:'vault-a'}),
    ]);
    assert.equal(requests.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(requests.filter(x=>x.status==='rejected').length,1);
    const prepared=requests.find(x=>x.status==='fulfilled');assert.ok(prepared?.status==='fulfilled');
    assert.equal(prepared.value.state,'PREPARED');assert.equal(prepared.value.operation,'PUT');assert.ok(prepared.value.id);
    const failed=requests.find(x=>x.status==='rejected');assert.ok(failed?.status==='rejected'&&String(failed.reason).includes('VERSION_CONFLICT'));
    const event=await fixture.pool.query<{audit_count:number;outbox_count:number;paired:boolean}>(`SELECT (SELECT count(*)::int FROM foundation.audit WHERE aggregate_id=$1) audit_count,
      (SELECT count(*)::int FROM foundation.outbox WHERE aggregate_id=$1) outbox_count,
      (SELECT bool_and(a.event_id=o.event_id AND a.aggregate_version=o.aggregate_version) FROM foundation.audit a JOIN foundation.outbox o USING(event_id) WHERE a.aggregate_id=$1) paired`,[`secret-intent:${prepared.value.id}`]);
    assert.deepEqual(event.rows[0],{audit_count:1,outbox_count:1,paired:true});
  }finally{await fixture.close();}
});

test('prepared-intent owner lock serializes competing owner version changes',async()=>{
  const fixture=await createPgFixture();
  const client=await fixture.pool.connect();
  const contender=await fixture.pool.connect();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('lock-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('lock-map','lock-tenant','erp','lock-map-external','ACTIVE',1)`);
    await client.query('BEGIN');
    const bindings=new PgSecretBindingRepository(((sql:string,values?:unknown[])=>client.query(sql,values)) as never);
    assert.equal(await bindings.getOwnerVersion({kind:'THIRD_PARTY_MAPPING',id:'lock-map',slot:'credential'}),1);
    await contender.query('BEGIN');await contender.query("SET LOCAL lock_timeout='100ms'");
    await assert.rejects(contender.query("UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id='lock-map'"),error=>typeof error==='object'&&error!==null&&'code'in error&&error.code==='55P03');
    await contender.query('ROLLBACK');await client.query('COMMIT');
    await contender.query("UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id='lock-map'");
  } finally {client.release();contender.release();await fixture.close();}
});

test('PUT runner stores once, binds only opaque ref, and completes inside local transaction',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('put-run-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('put-run-map','put-run-tenant','erp','put-run-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('put-run-admin');const actor={...await identity.verify(await identity.issueSession('put-run-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('put-run-permit','put-run-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0,lookupCalls=0,writeKey='';
    const stores={get:(id:string)=>id==='vault-put'?{put:async(request:{operationKey:string})=>{putCalls++;writeKey=request.operationKey;return{secretRef:'opaque-provider-ref' as never,receiptRef:'opaque-receipt' as never};},delete:async()=>({receiptRef:null}),lookup:async()=>{lookupCalls++;return{status:'UNKNOWN',operation:'WRITE'} as const;}}:null};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'put-run-map',slot:'credential'},operation:'PUT',providerId:'vault-put'});
    const outcome=await service.executeWrite(actor,prepared.id,'do-not-persist-this-secret');
    assert.equal(outcome.state,'COMPLETE');assert.equal(putCalls,1);assert.equal(lookupCalls,0);
    assert.equal(writeKey,`${prepared.id}:write`);
    assert.equal((await service.executeWrite(actor,prepared.id,'must-not-replay')).state,'COMPLETE');assert.equal(putCalls,1);
    const binding=await fixture.pool.query<{secret_ref:string;owner_version:number}>('SELECT secret_ref,owner_version FROM foundation.secret_binding WHERE owner_id=$1',['put-run-map']);
    assert.deepEqual({secret_ref:binding.rows[0]?.secret_ref,owner_version:Number(binding.rows[0]?.owner_version)},{secret_ref:'opaque-provider-ref',owner_version:2});
    const leaks=await fixture.pool.query<{count:number}>(`SELECT ((SELECT count(*) FROM foundation.audit WHERE action LIKE '%do-not-persist-this-secret%' OR request_id LIKE '%opaque-provider-ref%' OR request_id LIKE '%opaque-receipt%')+
      (SELECT count(*) FROM foundation.outbox WHERE payload::text LIKE '%do-not-persist-this-secret%' OR payload::text LIKE '%opaque-provider-ref%' OR payload::text LIKE '%opaque-receipt%')+
      (SELECT count(*) FROM foundation.secret_intent WHERE new_secret_ref='do-not-persist-this-secret'))::int count`);
    assert.equal(leaks.rows[0]?.count,0);
  }finally{await fixture.close();}
});

test('WRITE_UNKNOWN reconcile after a fresh service uses lookup only and never replays put',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('unknown-run-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('unknown-run-map','unknown-run-tenant','erp','unknown-run-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('unknown-run-admin');const actor={...await identity.verify(await identity.issueSession('unknown-run-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('unknown-run-permit','unknown-run-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    const sentinels=['do-not-leak-secret','password-sentinel-7d31','token-sentinel-94a2'];
    const hashes=sentinels.map(value=>createHash('sha256').update(value).digest('hex'));
    const providerFailure=`provider timeout ${sentinels.join(' ')} ${hashes.join(' ')}`;
    let putCalls=0,lookupCalls=0;
    const stores={get:()=>({put:async()=>{putCalls++;throw new Error(providerFailure);},delete:async()=>({receiptRef:null}),lookup:async()=>{lookupCalls++;return lookupCalls===1?{status:'UNKNOWN',operation:'WRITE'} as const:{status:'CONFIRMED',operation:'WRITE',secretRef:'recovered-opaque-ref' as never,receiptRef:'recovered-receipt' as never} as const;}})};
    const options={clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores};
    const first=new PgSecretIntentService(fixture.pool,options);
    const prepared=await first.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'unknown-run-map',slot:'credential'},operation:'PUT',providerId:'vault-recovery'});
    const writeResult=await first.executeWrite(actor,prepared.id,sentinels[0]!);
    assert.equal(writeResult.state,'WRITE_UNKNOWN');
    for(const marker of [...sentinels,...hashes]) assert.equal(JSON.stringify(writeResult).includes(marker),false);
    const restarted=new PgSecretIntentService(fixture.pool,options);
    const uncertain=await restarted.reconcileWrite(actor,prepared.id);
    assert.equal(uncertain.outcome,'UNKNOWN');assert.equal(putCalls,1);assert.equal(lookupCalls,1);
    assert.equal(await fixture.pool.query('SELECT 1 FROM foundation.secret_binding WHERE owner_id=$1',['unknown-run-map']).then(x=>x.rowCount),0);
    const recovered=await restarted.reconcileWrite(actor,prepared.id);
    assert.equal(recovered.state,'COMPLETE');assert.equal(putCalls,1);assert.equal(lookupCalls,2);
    const stored=await fixture.pool.query('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1',['unknown-run-map']);
    assert.equal(stored.rows[0]?.secret_ref,'recovered-opaque-ref');
    const persistedRows=await fixture.pool.query<{audit:string;outbox:string;intent:string}>(`SELECT
      COALESCE((SELECT string_agg(row_to_json(a)::text,' ') FROM foundation.audit a WHERE a.aggregate_id=$1),'') audit,
      COALESCE((SELECT string_agg(row_to_json(o)::text,' ') FROM foundation.outbox o WHERE o.aggregate_id=$1),'') outbox,
      COALESCE((SELECT string_agg(row_to_json(i)::text,' ') FROM foundation.secret_intent i WHERE i.id=$2),'') intent`,
    [`secret-intent:${prepared.id}`,prepared.id]);
    const persisted=JSON.stringify(persistedRows.rows[0]);
    for(const marker of [...sentinels,...hashes]) assert.equal(persisted.includes(marker),false,
      `secret sentinel or hash was persisted: ${marker}`);
  }finally{await fixture.close();}
});

test('confirmed provider write survives a failed local commit and resumes without another put',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('commit-fail-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('commit-fail-map','commit-fail-tenant','erp','commit-fail-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('commit-fail-admin');const actor={...await identity.verify(await identity.issueSession('commit-fail-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('commit-fail-permit','commit-fail-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0;
    const stores={get:()=>({put:async()=>{putCalls++;return{secretRef:'commit-opaque-ref' as never,receiptRef:null};},delete:async()=>({receiptRef:null}),lookup:async()=>({status:'UNKNOWN',operation:'WRITE'} as const)})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'commit-fail-map',slot:'credential'},operation:'PUT',providerId:'vault'});
    await fixture.pool.query(`CREATE FUNCTION foundation.reject_secret_commit_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.action='secret-intent.db_committed' THEN RAISE EXCEPTION 'commit-audit-failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_secret_commit_audit BEFORE INSERT ON foundation.audit FOR EACH ROW EXECUTE FUNCTION foundation.reject_secret_commit_audit()`);
    await assert.rejects(service.executeWrite(actor,prepared.id,'never-persist-secret'),/commit-audit-failure/);
    await fixture.pool.query('DROP TRIGGER reject_secret_commit_audit ON foundation.audit; DROP FUNCTION foundation.reject_secret_commit_audit()');
    assert.equal(putCalls,1);
    const pending=await fixture.pool.query<{state:string;new_secret_ref:string|null}>('SELECT state,new_secret_ref FROM foundation.secret_intent WHERE id=$1',[prepared.id]);
    assert.deepEqual(pending.rows[0],{state:'STORED',new_secret_ref:'commit-opaque-ref'});
    assert.equal((await service.executeWrite(actor,prepared.id,'ignored-secret')).state,'COMPLETE');
    assert.equal(putCalls,1);
  }finally{await fixture.close();}
});

test('revoked management permission blocks before Store and original actor resumes after reauthorization',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('blocked-run-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('blocked-run-map','blocked-run-tenant','erp','blocked-run-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('blocked-run-admin');const actor={...await identity.verify(await identity.issueSession('blocked-run-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('blocked-run-permit','blocked-run-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0;const stores={get:()=>({put:async()=>{putCalls++;return{secretRef:'resume-ref' as never,receiptRef:null};},delete:async()=>({receiptRef:null}),lookup:async()=>({status:'UNKNOWN',operation:'WRITE'} as const)})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'blocked-run-map',slot:'credential'},operation:'PUT',providerId:'vault'});
    await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['other'] WHERE id='blocked-run-permit'");
    const blocked=await service.executeWrite(actor,prepared.id,'no-secret-log');
    assert.equal(blocked.state,'BLOCKED_AUTH');assert.equal(putCalls,0);
    await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['secret:manage'] WHERE id='blocked-run-permit'");
    const resumed=await service.executeWrite(actor,prepared.id,'no-secret-log');
    assert.equal(resumed.state,'COMPLETE');assert.equal(putCalls,1);
    const stored=await fixture.pool.query<{state:string;resume_state:string|null}>('SELECT state,resume_state FROM foundation.secret_intent WHERE id=$1',[prepared.id]);
    assert.deepEqual(stored.rows[0],{state:'COMPLETE',resume_state:null});
  }finally{await fixture.close();}
});

test('ROTATE commits the new opaque ref and preserves old ref for C4 cleanup',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('rotate-run-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('rotate-run-map','rotate-run-tenant','erp','rotate-run-map-external','ACTIVE',1)`);
    await fixture.pool.query(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','rotate-run-map','credential','old-opaque-ref',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('rotate-run-admin');const actor={...await identity.verify(await identity.issueSession('rotate-run-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('rotate-run-permit','rotate-run-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0,deleteCalls=0;
    const stores={get:()=>({put:async()=>{putCalls++;return{secretRef:'new-opaque-ref' as never,receiptRef:'new-write-receipt' as never};},delete:async()=>{deleteCalls++;return{receiptRef:null};},lookup:async()=>({status:'UNKNOWN',operation:'WRITE'} as const)})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'rotate-run-map',slot:'credential'},operation:'ROTATE',providerId:'vault'});
    const rotated=await service.executeWrite(actor,prepared.id,'rotate-secret-input');
    assert.equal(rotated.state,'DB_COMMITTED');assert.equal(putCalls,1);assert.equal(deleteCalls,0);
    const binding=await fixture.pool.query<{secret_ref:string;owner_version:string|number}>('SELECT secret_ref,owner_version FROM foundation.secret_binding WHERE owner_id=$1',['rotate-run-map']);
    assert.deepEqual(binding.rows.map(x=>({secret_ref:x.secret_ref,owner_version:Number(x.owner_version)})),[{secret_ref:'new-opaque-ref',owner_version:3}]);
    const intent=await fixture.pool.query<{old_secret_ref:string;new_secret_ref:string;state:string}>('SELECT old_secret_ref,new_secret_ref,state FROM foundation.secret_intent WHERE id=$1',[prepared.id]);
    assert.deepEqual(intent.rows[0],{old_secret_ref:'old-opaque-ref',new_secret_ref:'new-opaque-ref',state:'DB_COMMITTED'});
  }finally{await fixture.close();}
});

test('FAILED_NO_EFFECT ends an unknown write without binding or replaying it',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('failed-write-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('failed-write-map','failed-write-tenant','erp','failed-write-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('failed-write-admin');const actor={...await identity.verify(await identity.issueSession('failed-write-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('failed-write-permit','failed-write-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0,lookupCalls=0;
    const stores={get:()=>({put:async()=>{putCalls++;throw new Error('write result unknown');},delete:async()=>({receiptRef:null}),lookup:async()=>{lookupCalls++;return{status:'FAILED_NO_EFFECT',operation:'WRITE',receiptRef:null} as const;}})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'failed-write-map',slot:'credential'},operation:'PUT',providerId:'vault'});
    assert.equal((await service.executeWrite(actor,prepared.id,'never-persist-secret')).state,'WRITE_UNKNOWN');
    assert.equal((await service.reconcileWrite(actor,prepared.id)).state,'FAILED');
    assert.equal((await service.executeWrite(actor,prepared.id,'must-not-replay')).state,'FAILED');
    assert.equal(putCalls,1);assert.equal(lookupCalls,1);
    assert.equal((await fixture.pool.query('SELECT count(*)::int n FROM foundation.secret_binding WHERE owner_id=$1',['failed-write-map'])).rows[0]?.n,0);
  }finally{await fixture.close();}
});

test('a different subject or session cannot take over a prepared secret intent',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('takeover-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('takeover-map','takeover-tenant','erp','takeover-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('takeover-admin');await identity.registerSubject('takeover-other');
    const original={...await identity.verify(await identity.issueSession('takeover-admin',60_000)),selectedTenantId:'ignored'};
    const anotherSession={...await identity.verify(await identity.issueSession('takeover-admin',60_000)),selectedTenantId:'ignored'};
    const anotherSubject={...await identity.verify(await identity.issueSession('takeover-other',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('takeover-permit','takeover-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0,lookupCalls=0;
    const stores={get:()=>({put:async()=>{putCalls++;return{secretRef:'takeover-ref' as never,receiptRef:null};},delete:async()=>({receiptRef:null}),lookup:async()=>{lookupCalls++;return{status:'UNKNOWN',operation:'WRITE'} as const;}})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(original,{owner:{kind:'THIRD_PARTY_MAPPING',id:'takeover-map',slot:'credential'},operation:'PUT',providerId:'vault'});
    await assert.rejects(service.executeWrite(anotherSession,prepared.id,'secret'),/FORBIDDEN/);
    await assert.rejects(service.reconcileWrite(anotherSubject,prepared.id),/FORBIDDEN/);
    assert.equal(putCalls,0);assert.equal(lookupCalls,0);
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.secret_intent WHERE id=$1',[prepared.id])).rows[0]?.state,'PREPARED');
  }finally{await fixture.close();}
});

test('a receipt for the wrong provider operation stays unknown and never binds a reference',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('wrong-receipt-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('wrong-receipt-map','wrong-receipt-tenant','erp','wrong-receipt-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('wrong-receipt-admin');const actor={...await identity.verify(await identity.issueSession('wrong-receipt-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('wrong-receipt-permit','wrong-receipt-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0,lookupCalls=0;const stores={get:()=>({put:async()=>{putCalls++;throw new Error('provider write outcome unknown');},delete:async()=>({receiptRef:null}),lookup:async()=>{lookupCalls++;if(lookupCalls===2)return{status:'FAILED_NO_EFFECT',operation:'DELETE',receiptRef:null} as const;return lookupCalls===1?{status:'CONFIRMED',operation:'DELETE',receiptRef:'wrong-operation-receipt' as never} as const:{status:'CONFIRMED',operation:'WRITE',secretRef:'valid-recovered-ref' as never,receiptRef:'valid-write-receipt' as never} as const;}})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'wrong-receipt-map',slot:'credential'},operation:'PUT',providerId:'vault'});
    assert.equal((await service.executeWrite(actor,prepared.id,'secret')).state,'WRITE_UNKNOWN');
    assert.equal((await service.reconcileWrite(actor,prepared.id)).state,'WRITE_UNKNOWN');
    assert.equal(await fixture.pool.query('SELECT count(*)::int n FROM foundation.secret_binding WHERE owner_id=$1',['wrong-receipt-map']).then(x=>x.rows[0]?.n),0);
    assert.equal((await service.reconcileWrite(actor,prepared.id)).state,'WRITE_UNKNOWN');
    assert.equal((await service.reconcileWrite(actor,prepared.id)).state,'COMPLETE');assert.equal(putCalls,1);assert.equal(lookupCalls,3);
  }finally{await fixture.close();}
});

test('revoking the bound actor session blocks the intent before Store access',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('revoked-session-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('revoked-session-map','revoked-session-tenant','erp','revoked-session-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('revoked-session-admin');const actor={...await identity.verify(await identity.issueSession('revoked-session-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('revoked-session-permit','revoked-session-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0,lookupCalls=0;
    const stores={get:()=>({put:async()=>{putCalls++;return{secretRef:'revoked-session-ref' as never,receiptRef:null};},delete:async()=>({receiptRef:null}),lookup:async()=>{lookupCalls++;return{status:'UNKNOWN',operation:'WRITE'} as const;}})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'revoked-session-map',slot:'credential'},operation:'PUT',providerId:'vault'});
    await fixture.pool.query('DELETE FROM foundation.identity_session WHERE id::text=$1 AND subject_id=$2',[actor.sessionRef,actor.subjectId]);
    assert.equal((await service.executeWrite(actor,prepared.id,'secret')).state,'BLOCKED_AUTH');
    assert.equal(putCalls,0);assert.equal(lookupCalls,0);
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.secret_intent WHERE id=$1',[prepared.id])).rows[0]?.state,'BLOCKED_AUTH');
  }finally{await fixture.close();}
});

test('owner-version conflict never replaces a concurrent update and schedules the new ref for receipt-only cleanup',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('version-race-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('version-race-map','version-race-tenant','erp','version-race-map-external','ACTIVE',1)`);
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('version-race-admin');const actor={...await identity.verify(await identity.issueSession('version-race-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('version-race-permit','version-race-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let putCalls=0,deleteCalls=0;
    const stores={get:()=>({put:async()=>{putCalls++;return{secretRef:'orphan-new-ref' as never,receiptRef:'orphan-write-receipt' as never};},delete:async()=>{deleteCalls++;return{receiptRef:null};},lookup:async()=>({status:'UNKNOWN',operation:'WRITE'} as const)})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'version-race-map',slot:'credential'},operation:'PUT',providerId:'vault'});
    await fixture.pool.query("UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id='version-race-map'");
    await fixture.pool.query("INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','version-race-map','credential','concurrent-current-ref',2)");
    const outcome=await service.executeWrite(actor,prepared.id,'secret');
    assert.equal(outcome.state,'CLEANUP_PENDING');
    assert.deepEqual(await fixture.pool.query<{state:string;cleanup_target:string;new_secret_ref:string;version:number}>(
      'SELECT state,cleanup_target,new_secret_ref,version::int FROM foundation.secret_intent WHERE id=$1',[prepared.id]).then(x=>x.rows[0]),
    {state:'CLEANUP_PENDING',cleanup_target:'NEW_REF',new_secret_ref:'orphan-new-ref',version:4});
    assert.equal((await fixture.pool.query('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1',['version-race-map'])).rows[0]?.secret_ref,'concurrent-current-ref');
    assert.equal(putCalls,1);assert.equal(deleteCalls,0);
  }finally{await fixture.close();}
});

test('DELETE removes the binding only after the provider confirms the old ref deletion',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('delete-run-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('delete-run-map','delete-run-tenant','erp','delete-run-map-external','ACTIVE',1)`);
    await fixture.pool.query("INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','delete-run-map','credential','old-delete-ref',1)");
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('delete-run-admin');const actor={...await identity.verify(await identity.issueSession('delete-run-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('delete-run-permit','delete-run-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let deleteCalls=0,lookupCalls=0,deletedRef='';
    const stores={get:()=>({put:async()=>({secretRef:'unused' as never,receiptRef:null}),delete:async(request:{secretRef:string})=>{deleteCalls++;deletedRef=request.secretRef;return{receiptRef:'delete-receipt' as never};},lookup:async()=>{lookupCalls++;return{status:'UNKNOWN',operation:'DELETE'} as const;}})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'delete-run-map',slot:'credential'},operation:'DELETE',providerId:'vault'});
    await fixture.pool.query("UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id='delete-run-map'");
    const result=await service.executeDelete(actor,prepared.id);
    assert.equal(result.state,'COMPLETE');assert.equal(deletedRef,'old-delete-ref');assert.equal(deleteCalls,1);assert.equal(lookupCalls,0);
    const deleteEvents = await fixture.pool.query(
      "SELECT aggregate_version::int AS version FROM foundation.outbox WHERE aggregate_id=$1 ORDER BY aggregate_version",
      ['secret-intent:' + prepared.id],
    );
    assert.deepEqual(deleteEvents.rows.map(row => row.version), [1, 2, 3, 4, 5]);
    assert.equal((await fixture.pool.query('SELECT count(*)::int n FROM foundation.secret_binding WHERE owner_id=$1',['delete-run-map'])).rows[0]?.n,0);
    await fixture.pool.query(`
      INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version)
      SELECT 'THIRD_PARTY_MAPPING',id,'credential','next-ref',version
      FROM foundation.third_party_tenant_mapping WHERE id='delete-run-map'
    `);
    const conflicted = await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'delete-run-map',slot:'credential'},operation:'DELETE',providerId:'vault'});
    await fixture.pool.query("UPDATE foundation.secret_binding SET secret_ref='changed-ref' WHERE owner_id='delete-run-map'");
    assert.deepEqual(await service.executeDelete(actor,conflicted.id),{intentId:conflicted.id,state:'CONFLICT',outcome:'CONFLICT'});
    assert.equal(deleteCalls,1);
  }finally{await fixture.close();}
});

test('unknown DELETE keeps the reference bound and recovery reconciles without replay',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('delete-unknown-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('delete-unknown-map','delete-unknown-tenant','erp','delete-unknown-map-external','ACTIVE',1)`);
    await fixture.pool.query("INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','delete-unknown-map','credential','retained-delete-ref',1)");
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('delete-unknown-admin');const actor={...await identity.verify(await identity.issueSession('delete-unknown-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('delete-unknown-permit','delete-unknown-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let deleteCalls=0,lookupCalls=0;
    const stores={get:()=>({put:async()=>({secretRef:'unused' as never,receiptRef:null}),delete:async()=>{deleteCalls++;throw new Error('delete outcome unknown');},lookup:async()=>{lookupCalls++;return lookupCalls===1?{status:'NOT_FOUND',operation:'DELETE'} as const:lookupCalls===2?{status:'UNKNOWN',operation:'DELETE'} as const:{status:'CONFIRMED',operation:'DELETE',receiptRef:'confirmed-delete-receipt' as never} as const;}})};
    const options={clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores};
    const first=new PgSecretIntentService(fixture.pool,options);
    const prepared=await first.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'delete-unknown-map',slot:'credential'},operation:'DELETE',providerId:'vault'});
    assert.equal((await first.executeDelete(actor,prepared.id)).state,'DELETE_UNKNOWN');
    assert.equal((await fixture.pool.query('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1',['delete-unknown-map'])).rows[0]?.secret_ref,'retained-delete-ref');
    const restarted=new PgSecretIntentService(fixture.pool,options);
    await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['other'] WHERE id='delete-unknown-permit'");
    assert.equal((await restarted.reconcileDelete(actor,prepared.id)).state,'BLOCKED_AUTH');assert.equal(lookupCalls,0);
    await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['secret:manage'] WHERE id='delete-unknown-permit'");
    assert.equal((await restarted.reconcileDelete(actor,prepared.id)).state,'DELETE_UNKNOWN');
    assert.equal((await fixture.pool.query('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1',['delete-unknown-map'])).rows[0]?.secret_ref,'retained-delete-ref');
    assert.equal((await restarted.reconcileDelete(actor,prepared.id)).state,'DELETE_UNKNOWN');
    assert.equal((await restarted.reconcileDelete(actor,prepared.id)).state,'COMPLETE');
    assert.equal(deleteCalls,1);assert.equal(lookupCalls,3);
    assert.equal((await fixture.pool.query('SELECT count(*)::int n FROM foundation.secret_binding WHERE owner_id=$1',['delete-unknown-map'])).rows[0]?.n,0);
  }finally{await fixture.close();}
});

test('confirmed DELETE survives a failed local commit and retries without another provider call',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('delete-commit-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('delete-commit-map','delete-commit-tenant','erp','delete-commit-map-external','ACTIVE',1)`);
    await fixture.pool.query("INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','delete-commit-map','credential','delete-commit-ref',1)");
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('delete-commit-admin');const actor={...await identity.verify(await identity.issueSession('delete-commit-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('delete-commit-permit','delete-commit-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let deleteCalls=0;const stores={get:()=>({put:async()=>({secretRef:'unused' as never,receiptRef:null}),delete:async()=>{deleteCalls++;return{receiptRef:'delete-commit-receipt' as never};},lookup:async()=>({status:'UNKNOWN',operation:'DELETE'} as const)})};
    const options={clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores};const service=new PgSecretIntentService(fixture.pool,options);
    const prepared=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'delete-commit-map',slot:'credential'},operation:'DELETE',providerId:'vault'});
    await fixture.pool.query(`CREATE FUNCTION foundation.reject_secret_delete_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.action='secret-intent.db_committed' THEN RAISE EXCEPTION 'delete-commit-audit-failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_secret_delete_audit BEFORE INSERT ON foundation.audit FOR EACH ROW EXECUTE FUNCTION foundation.reject_secret_delete_audit()`);
    await assert.rejects(service.executeDelete(actor,prepared.id),/delete-commit-audit-failure/);
    await fixture.pool.query('DROP TRIGGER reject_secret_delete_audit ON foundation.audit; DROP FUNCTION foundation.reject_secret_delete_audit()');
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.secret_intent WHERE id=$1',[prepared.id])).rows[0]?.state,'STORE_DELETED');
    assert.equal((await fixture.pool.query('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1',['delete-commit-map'])).rows[0]?.secret_ref,'delete-commit-ref');
    assert.equal((await new PgSecretIntentService(fixture.pool,options).executeDelete(actor,prepared.id)).state,'COMPLETE');
    assert.equal(deleteCalls,1);assert.equal((await fixture.pool.query('SELECT count(*)::int n FROM foundation.secret_binding WHERE owner_id=$1',['delete-commit-map'])).rows[0]?.n,0);
  }finally{await fixture.close();}
});

test('concurrent DELETE attempts claim one provider call across service instances',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('delete-race-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('delete-race-map','delete-race-tenant','erp','delete-race-map-external','ACTIVE',1)`);
    await fixture.pool.query("INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','delete-race-map','credential','delete-race-ref',1)");
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('delete-race-admin');const actor={...await identity.verify(await identity.issueSession('delete-race-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('delete-race-permit','delete-race-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    let deleteCalls=0,lookupCalls=0,deleteKey='',started!:()=>void,finish!:(value:{readonly receiptRef:null})=>void;
    const deleting=new Promise<{readonly receiptRef:null}>(resolve=>{finish=resolve;});const callStarted=new Promise<void>(resolve=>{started=resolve;});
    const stores={get:()=>({put:async()=>({secretRef:'unused' as never,receiptRef:null}),delete:async(request:{operationKey:string})=>{deleteCalls++;deleteKey=request.operationKey;started();return deleting;},lookup:async()=>{lookupCalls++;return{status:'UNKNOWN',operation:'DELETE'} as const;}})};
    const options={clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores};
    const first=new PgSecretIntentService(fixture.pool,options),second=new PgSecretIntentService(fixture.pool,options);
    const prepared=await first.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'delete-race-map',slot:'credential'},operation:'DELETE',providerId:'vault'});
    assert.equal(deleteKey,'');
    const firstRun=first.executeDelete(actor,prepared.id);await callStarted;
    assert.equal(deleteKey,`${prepared.id}:delete`);
    const secondResult=await second.executeDelete(actor,prepared.id);
    assert.equal(secondResult.state,'DELETE_UNKNOWN');assert.equal(deleteCalls,1);assert.equal(lookupCalls,1);
    finish({receiptRef:null});assert.equal((await firstRun).state,'COMPLETE');assert.equal(deleteCalls,1);
  }finally{await fixture.close();}
});

test('ROTATE cleanup deletes only the old ref and orphan cleanup deletes only the unbound new ref',async()=>{
  const fixture=await createPgFixture();
  try{
    await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('cleanup-run-tenant',NULL,'owner','ACTIVE','READY','SHARED',1)`);
    await fixture.pool.query(`INSERT INTO foundation.third_party_tenant_mapping(id,tenant_id,system_code,external_tenant_id,state,version) VALUES('cleanup-run-map','cleanup-run-tenant','erp','cleanup-run-map-external','ACTIVE',1)`);
    await fixture.pool.query("INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES('THIRD_PARTY_MAPPING','cleanup-run-map','credential','cleanup-old-ref',1)");
    const identity=new PgSessionIdentityAdapter(fixture.pool);await identity.registerSubject('cleanup-run-admin');const actor={...await identity.verify(await identity.issueSession('cleanup-run-admin',60_000)),selectedTenantId:'ignored'};
    await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES('cleanup-run-permit','cleanup-run-admin','PLATFORM',NULL,ARRAY['secret:manage'],false,'ACTIVE',1)");
    const deleted:string[]=[];const deleteKeys:string[]=[];const lookupKeys:string[]=[];
    const preDispatchStates:Array<{key:string;persistedKey:string;state:string;cleanupNoEffect:boolean;target:string|null}>=[];
    let writeId=0,deleteCalls=0,lookupCalls=0,rotateId='';
    const stores={get:()=>({put:async()=>({secretRef:`cleanup-new-ref-${++writeId}` as never,receiptRef:null}),delete:async(request:{secretRef:string;operationKey:string})=>{
      deleteCalls++;deleted.push(request.secretRef);deleteKeys.push(request.operationKey);
      if(request.secretRef==='cleanup-old-ref'){
        const persisted=await fixture.pool.query<{delete_key:string;state:string;cleanup_no_effect:boolean;cleanup_target:string|null}>(
          'SELECT delete_key,state,cleanup_no_effect,cleanup_target FROM foundation.secret_intent WHERE id=$1',[rotateId]);
        preDispatchStates.push({key:request.operationKey,persistedKey:persisted.rows[0]!.delete_key,state:persisted.rows[0]!.state,
          cleanupNoEffect:persisted.rows[0]!.cleanup_no_effect,target:persisted.rows[0]!.cleanup_target});
        throw new Error('delete outcome unknown');
      }
      return{receiptRef:`receipt-${deleteCalls}` as never};
    },lookup:async(request:{operationKey:string})=>{
      lookupCalls++;lookupKeys.push(request.operationKey);
      const oldKey=`${rotateId}:delete`;
      if(request.operationKey===oldKey)return{status:'FAILED_NO_EFFECT',operation:'DELETE',receiptRef:null} as const;
      return lookupKeys.filter(key=>key===request.operationKey).length===1
        ?{status:'UNKNOWN',operation:'DELETE'} as const:{status:'CONFIRMED',operation:'DELETE',receiptRef:'retry-receipt' as never} as const;
    }})};
    const service=new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    const rotate=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'cleanup-run-map',slot:'credential'},operation:'ROTATE',providerId:'vault'});
    rotateId=rotate.id;
    assert.equal((await service.executeWrite(actor,rotate.id,'secret')).state,'DB_COMMITTED');
    const resumed = new PgSecretIntentService(fixture.pool,{clock:{now:()=> '2026-01-01T00:00:00.000Z'},secretStores:stores});
    assert.equal((await resumed.executeWrite(actor,rotate.id,'secret')).state,'DB_COMMITTED');
    assert.equal(writeId,1);
    assert.equal(deleteCalls,0);
    assert.equal((await service.executeCleanup(actor,rotate.id)).state,'DELETE_UNKNOWN');
    await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['other'] WHERE id='cleanup-run-permit'");
    assert.equal((await service.reconcileDelete(actor,rotate.id)).state,'BLOCKED_AUTH');assert.equal(lookupCalls,0);
    await fixture.pool.query("UPDATE foundation.administrator SET actions=ARRAY['secret:manage'] WHERE id='cleanup-run-permit'");
    assert.equal((await service.reconcileDelete(actor,rotate.id)).state,'CLEANUP_PENDING');
    assert.equal((await resumed.executeCleanup(actor,rotate.id)).state,'DELETE_UNKNOWN');
    const retryKey=deleteKeys[1]!;
    assert.notEqual(deleteKeys[0],retryKey);
    assert.deepEqual(preDispatchStates,[
      {key:deleteKeys[0]!,persistedKey:deleteKeys[0]!,state:'DELETE_UNKNOWN',cleanupNoEffect:false,target:'OLD_REF'},
      {key:retryKey,persistedKey:retryKey,state:'DELETE_UNKNOWN',cleanupNoEffect:false,target:'OLD_REF'},
    ],'each provider delete must use a durable key and state written before dispatch');
    assert.equal((await resumed.reconcileDelete(actor,rotate.id)).state,'DELETE_UNKNOWN');
    assert.equal((await resumed.reconcileDelete(actor,rotate.id)).state,'COMPLETE');
    assert.deepEqual(lookupKeys,[deleteKeys[0],retryKey,retryKey]);
    assert.deepEqual(deleted,['cleanup-old-ref','cleanup-old-ref']);
    assert.equal(deleteCalls,2);assert.equal(lookupCalls,3);
    const {rows:secretEvents}=await fixture.pool.query<{document:string}>(`SELECT to_jsonb(a)::text AS document FROM foundation.audit a WHERE a.aggregate_id=$1
      UNION ALL SELECT to_jsonb(o)::text FROM foundation.outbox o WHERE o.aggregate_id=$1`,['secret-intent:'+rotate.id]);
    for(const event of secretEvents) for(const sensitive of ['cleanup-old-ref','cleanup-new-ref-1','cleanup-new-ref-2',...deleteKeys])
      assert.equal(event.document.includes(sensitive),false,'audit/outbox must not persist secret references or provider keys');
    const alerts = await fixture.pool.query(
      "SELECT action FROM foundation.audit WHERE request_id=$1 AND action='secret-intent.cleanup-no-effect'", [rotate.id],
    );
    assert.equal(alerts.rowCount, 1);
    const { rows: committedEvents } = await fixture.pool.query(
      "SELECT aggregate_version::int AS version FROM foundation.outbox WHERE aggregate_id=$1 AND type='secret-intent.db_committed'",
      ['secret-intent:' + rotate.id],
    );
    assert.deepEqual(committedEvents, [{ version: 4 }]);
    assert.equal((await fixture.pool.query('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1',['cleanup-run-map'])).rows[0]?.secret_ref,'cleanup-new-ref-1');
    const orphan=await service.prepare(actor,{owner:{kind:'THIRD_PARTY_MAPPING',id:'cleanup-run-map',slot:'second-credential'},operation:'PUT',providerId:'vault'});
    await fixture.pool.query("UPDATE foundation.third_party_tenant_mapping SET version=version+1 WHERE id='cleanup-run-map'");
    // PUT的新ref因owner竞争落入显式NEW_REF清理状态；不得触碰已绑定的轮换结果。
    assert.equal((await service.executeWrite(actor,orphan.id,'orphan-secret')).state,'CLEANUP_PENDING');
    assert.equal((await service.executeCleanup(actor,orphan.id)).state,'COMPLETE');
    assert.deepEqual(deleted,['cleanup-old-ref','cleanup-old-ref','cleanup-new-ref-2']);assert.equal(deleteCalls,3);
    assert.equal((await fixture.pool.query('SELECT secret_ref FROM foundation.secret_binding WHERE owner_id=$1 AND owner_slot=$2',['cleanup-run-map','credential'])).rows[0]?.secret_ref,'cleanup-new-ref-1');
  }finally{await fixture.close();}
});

test('migration 023 backfills attempted cleanup and preserves first-time orphan cleanup', async () => {
  const migration = '023-secret-cleanup-no-effect.sql';
  const fixture = await createPgFixture(migration);
  try {
    await fixture.pool.query(`
      INSERT INTO foundation.secret_intent (
        id, owner_kind, owner_id, owner_slot, operation, expected_owner_version,
        actor_subject_id, actor_session_ref, provider_id, write_key, delete_key,
        new_secret_ref, cleanup_target, state, resume_state, version, created_at, updated_at
      )
      SELECT id, 'THIRD_PARTY_MAPPING', id, 'credential', 'PUT', 1,
        'admin', 'session', 'vault', id || ':write', id || ':delete',
        'new-ref', 'NEW_REF', state, resume_state, 3, now(), now()
      FROM (VALUES ('attempted', 'CLEANUP_PENDING', NULL), ('new', 'CLEANUP_PENDING', NULL),
                   ('blocked', 'BLOCKED_AUTH', 'CLEANUP_PENDING')) AS sample(id, state, resume_state)
    `);
    await fixture.pool.query(`
      INSERT INTO foundation.audit (event_id, aggregate_id, aggregate_version, actor_id, action, request_id, occurred_at)
      SELECT id, 'secret-intent:' || id, 2, 'admin', 'secret-intent.cleanup-no-effect', id, now()
      FROM (VALUES ('attempted'), ('blocked')) AS sample(id)
    `);
    await fixture.pool.query(readFileSync('packages/tenant-postgres/migrations/' + migration, 'utf8'));
    const { rows } = await fixture.pool.query('SELECT id, cleanup_no_effect, version::int FROM foundation.secret_intent ORDER BY id');
    assert.deepEqual(rows, [
      { id: 'attempted', cleanup_no_effect: true, version: 3 },
      { id: 'blocked', cleanup_no_effect: true, version: 3 },
      { id: 'new', cleanup_no_effect: false, version: 3 },
    ]);
    await assert.rejects(
      fixture.pool.query("UPDATE foundation.secret_intent SET updated_at=now() WHERE id='attempted'"),
      /secret intent version must advance once/,
    );
  } finally {
    await fixture.close();
  }
});
