import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PgOutboxDispatcher } from '@ts-foundation/tenant-postgres';
import type { TenantEvent } from '@ts-foundation/tenant-contracts';
import { createPgFixture } from './fixture.js';

const fixture=await createPgFixture();
after(()=>fixture.close());

test('outbox dispatcher requires the publish timeout to fit inside the lease',()=>{
  assert.throws(()=>new PgOutboxDispatcher({pool:{connect(){throw new Error('not used');}} as never,
    publisher:{async publish(){}},leaseMs:1_000,publishTimeoutMs:1_000}),{code:'INVALID_INPUT'});
});

test('outbox delivery index is built online and swapped without removing the ready-row index first',async()=>{
  const legacy=await createPgFixture('034z-outbox-delivery-index-build.sql');
  try{
    const transactional=readFileSync('packages/tenant-postgres/migrations/034-outbox-delivery.sql','utf8');
    assert.match(transactional,/ADD COLUMN available_at timestamptz NOT NULL DEFAULT (?:CURRENT_TIMESTAMP|now\(\))/,
      'existing outbox rows must receive a non-volatile fast default');
    assert.doesNotMatch(transactional,/ADD COLUMN available_at[^,]*DEFAULT\s+clock_timestamp\(\)/,
      'a volatile default would rewrite and exclusively lock the populated outbox');
    assert.doesNotMatch(transactional,/CREATE INDEX outbox_delivery_ready\s/,
      'the transactional migration must not block writes while building the outbox index');
    const build=readFileSync('packages/tenant-postgres/migrations/034z-outbox-delivery-index-build.sql','utf8');
    const drop=readFileSync('packages/tenant-postgres/migrations/034z-outbox-delivery-index-drop.sql','utf8');
    const rename=readFileSync('packages/tenant-postgres/migrations/034z-outbox-delivery-index-rename.sql','utf8');
    assert.match(build,/CREATE INDEX CONCURRENTLY outbox_delivery_ready_v2/);
    assert.doesNotMatch(build,/^\s*(BEGIN|COMMIT)\s*;/m);
    assert.match(drop,/DROP INDEX CONCURRENTLY IF EXISTS foundation\.outbox_delivery_ready/);
    assert.match(rename,/ALTER INDEX foundation\.outbox_delivery_ready_v2 RENAME TO outbox_delivery_ready/);

    // 模拟已完成旧版034迁移的数据库，切换前保留原索引并写入待投递事件。
    await legacy.pool.query('CREATE INDEX outbox_delivery_ready ON foundation.outbox(available_at,occurred_at,event_id) WHERE delivered_at IS NULL AND dead_lettered_at IS NULL');
    for(let index=0;index<10;index++){
      const eventId=randomUUID();
      await legacy.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
        VALUES($1,$1,1,'tenant.created',$2::jsonb,clock_timestamp())`,[eventId,JSON.stringify({tenantId:eventId})]);
    }
    await legacy.pool.query(build);
    const both=await legacy.pool.query<{name:string;valid:boolean}>(`SELECT i.relname AS name,x.indisvalid AS valid
      FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid='foundation.outbox'::regclass
      AND i.relname IN ('outbox_delivery_ready','outbox_delivery_ready_v2') ORDER BY i.relname`);
    assert.deepEqual(both.rows,[{name:'outbox_delivery_ready',valid:true},{name:'outbox_delivery_ready_v2',valid:true}]);
    await legacy.pool.query(drop);
    await legacy.pool.query(rename);
    const final=await legacy.pool.query<{name:string;valid:boolean;predicate:string}>(`SELECT i.relname AS name,x.indisvalid AS valid,
      pg_get_expr(x.indpred,x.indrelid) AS predicate FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
      WHERE x.indrelid='foundation.outbox'::regclass AND i.relname='outbox_delivery_ready'`);
    assert.equal(final.rows[0]?.valid,true);
    assert.match(final.rows[0]?.predicate??'',/delivered_at IS NULL/);
    assert.match(final.rows[0]?.predicate??'',/dead_lettered_at IS NULL/);
    assert.equal((await legacy.pool.query('SELECT count(*)::int AS count FROM foundation.outbox')).rows[0]?.count,10);
  }finally{await legacy.close();}
});

test('outbox dispatch leases rows, publishes the versioned event, and acknowledges once',async()=>{
  const eventId=randomUUID();
  await insertEvent(eventId);
  const published:TenantEvent[]=[];
  const dispatcher=new PgOutboxDispatcher({ pool:fixture.pool,publisher:{ async publish(event){published.push(event);} } });
  assert.deepEqual(await dispatcher.dispatchBatch('outbox-worker-a'),
    { claimed:1,delivered:1,deferred:0,deadLettered:0,leaseLost:0 });
  assert.equal(published[0]?.eventId,eventId);
  assert.equal(published[0]?.schemaVersion,1);
  const row=(await fixture.pool.query<{ delivered_at:Date|null; lease_owner:string|null; attempt:number }>(
    'SELECT delivered_at,lease_owner,attempt FROM foundation.outbox WHERE event_id=$1',[eventId])).rows[0];
  assert.ok(row?.delivered_at); assert.equal(row?.lease_owner,null); assert.equal(row?.attempt,1);
  assert.equal((await dispatcher.dispatchBatch('outbox-worker-a')).claimed,0);
  assert.equal(published.length,1);
});

test('failed delivery stores only a safe code and defers retry with the same event identity',async()=>{
  const eventId=randomUUID();
  await insertEvent(eventId);
  let calls=0;
  const failing=new PgOutboxDispatcher({ pool:fixture.pool,maxAttempts:3,publisher:{ async publish(){calls++;throw new Error('credential=must-not-persist');} } });
  const first=await failing.dispatchBatch('outbox-worker-b');
  assert.equal(first.deferred,1); assert.equal(calls,1);
  const row=(await fixture.pool.query<{ attempt:number; last_failure_code:string; available:boolean; delivered_at:Date|null }>(
    `SELECT attempt,last_failure_code,available_at>clock_timestamp() AS available,delivered_at
     FROM foundation.outbox WHERE event_id=$1`,[eventId])).rows[0];
  assert.equal(row?.attempt,1); assert.equal(row?.last_failure_code,'DELIVERY_FAILED');
  assert.equal(row?.available,true); assert.equal(row?.delivered_at,null);
  const raw=JSON.stringify(row);
  assert.equal(raw.includes('must-not-persist'),false);
});

test('parallel dispatchers cannot claim the same live lease',async()=>{
  const eventId=randomUUID();
  await insertEvent(eventId);
  let release!:()=>void;
  let started!:()=>void;
  const startedPromise=new Promise<void>(resolve=>{started=resolve;});
  const releasePromise=new Promise<void>(resolve=>{release=resolve;});
  const publisher={ async publish(){started();await releasePromise;} };
  const first=new PgOutboxDispatcher({ pool:fixture.pool,publisher });
  const second=new PgOutboxDispatcher({ pool:fixture.pool,publisher:{async publish(){throw new Error('duplicate claim');}} });
  const running=first.dispatchBatch('outbox-worker-c');
  await startedPromise;
  const concurrent=await second.dispatchBatch('outbox-worker-d');
  assert.equal(concurrent.claimed,0);
  release();
  assert.equal((await running).delivered,1);
});

test('an expired owner cannot acknowledge a redelivered event; delivery remains at least once with the same event id',async()=>{
  const eventId=randomUUID();
  await insertEvent(eventId);
  let releaseFirst!:()=>void;
  let firstStarted!:()=>void;
  const started=new Promise<void>(resolve=>{firstStarted=resolve;});
  const holdFirst=new Promise<void>(resolve=>{releaseFirst=resolve;});
  const observed:string[]=[];
  const first=new PgOutboxDispatcher({ pool:fixture.pool,publisher:{async publish(event){observed.push(event.eventId);firstStarted();await holdFirst;}} });
  const second=new PgOutboxDispatcher({ pool:fixture.pool,publisher:{async publish(event){observed.push(event.eventId);}} });
  const firstRun=first.dispatchBatch('expired-outbox-owner');
  await started;
  await fixture.pool.query('UPDATE foundation.outbox SET lease_until=clock_timestamp()-interval \'1 second\' WHERE event_id=$1',[eventId]);
  const takeover=await second.dispatchBatch('replacement-outbox-owner');
  assert.equal(takeover.delivered,1);
  releaseFirst();
  assert.equal((await firstRun).leaseLost,1);
  assert.deepEqual(observed,[eventId,eventId]);
  const row=(await fixture.pool.query<{ delivered_at:Date|null; attempt:number }>(
    'SELECT delivered_at,attempt FROM foundation.outbox WHERE event_id=$1',[eventId])).rows[0];
  assert.ok(row?.delivered_at); assert.equal(row?.attempt,2);
});

test('invalid or secret-bearing payload is never sent and is quarantined after the configured attempts',async()=>{
  const eventId=randomUUID();
  await insertEvent(eventId);
  await fixture.pool.query('UPDATE foundation.outbox SET payload=$2::jsonb WHERE event_id=$1',
    [eventId,JSON.stringify({tenantId:eventId,runtimeSecretRef:'never-dispatch'})]);
  let calls=0;
  const dispatcher=new PgOutboxDispatcher({ pool:fixture.pool,maxAttempts:1,publisher:{async publish(){calls++;}} });
  const result=await dispatcher.dispatchBatch('outbox-worker-e');
  assert.equal(result.deadLettered,1); assert.equal(calls,0);
  const row=(await fixture.pool.query<{ dead_lettered_at:Date|null; delivered_at:Date|null; last_failure_code:string }>(
    'SELECT dead_lettered_at,delivered_at,last_failure_code FROM foundation.outbox WHERE event_id=$1',[eventId])).rows[0];
  assert.ok(row?.dead_lettered_at); assert.equal(row?.delivered_at,null); assert.equal(row?.last_failure_code,'INVALID_EVENT');
});

async function insertEvent(eventId:string):Promise<void>{
  await fixture.pool.query(`INSERT INTO foundation.outbox(event_id,aggregate_id,aggregate_version,type,payload,occurred_at)
    VALUES($1,$2,1,'tenant.created',$3::jsonb,clock_timestamp())`,
  [eventId,eventId,JSON.stringify({tenantId:eventId})]);
}
