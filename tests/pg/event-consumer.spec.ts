import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { PgTenantEventConsumer } from '@ts-foundation/tenant-postgres';
import type { TenantEventApply } from '@ts-foundation/tenant-postgres';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

function event(aggregateId: string, aggregateVersion: number, eventId = randomUUID()) {
  return {
    schemaVersion: 1 as const, eventId, aggregateId, aggregateVersion,
    type: 'tenant.created', payload: { tenantId: aggregateId }, occurredAt: '2026-11-20T00:00:00.000Z',
  };
}

async function createEffectTable(): Promise<string> {
  const table = `event_effect_${randomUUID().replaceAll('-','')}`;
  await fixture.pool.query(`CREATE TABLE foundation.${table} (event_id text PRIMARY KEY,aggregate_id text NOT NULL,aggregate_version bigint NOT NULL)`);
  return table;
}

test('event consumer commits the handler effect, inbox, and watermark atomically; duplicate delivery applies once', async () => {
  const table = await createEffectTable();
  const aggregateId = `aggregate-${randomUUID()}`;
  const message = event(aggregateId,1);
  const apply: TenantEventApply = async (incoming, query) => {
    await query(`INSERT INTO foundation.${table}(event_id,aggregate_id,aggregate_version) VALUES($1,$2,$3)`,
      [incoming.eventId,incoming.aggregateId,incoming.aggregateVersion]);
  };
  const consumerA = new PgTenantEventConsumer({ pool:fixture.pool,consumerId:`consumer-${table}`,apply });
  const consumerB = new PgTenantEventConsumer({ pool:fixture.pool,consumerId:`consumer-${table}`,apply });

  const outcomes = await Promise.all([consumerA.consume(message),consumerB.consume(message)]);
  assert.deepEqual([...outcomes].sort(),['APPLIED','DUPLICATE']);
  assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM foundation.${table}`)).rows[0]?.count,1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.event_consumer_inbox WHERE consumer_id=$1',[`consumer-${table}`])).rows[0]?.count,1);
  assert.equal(Number((await fixture.pool.query('SELECT highest_version FROM foundation.event_consumer_watermark WHERE consumer_id=$1 AND aggregate_id=$2',
    [`consumer-${table}`,aggregateId])).rows[0]?.highest_version),1);
});

test('a lost COMMIT acknowledgement evicts the connection and redelivery resolves as duplicate', async () => {
  const table = await createEffectTable();
  const aggregateId = `aggregate-${randomUUID()}`;
  const consumerId = `consumer-${table}`;
  const message = event(aggregateId,1);
  let releasedWith: Error | undefined;
  const uncertainCommitPool = {
    async connect() {
      const client = await fixture.pool.connect();
      const query = client.query.bind(client) as unknown as (sql: string, values?: readonly unknown[]) => Promise<unknown>;
      const wrapped = {
        async query(sql: string, values?: readonly unknown[]) {
          const result = await query(sql, values);
          if (sql === 'COMMIT') throw new Error('commit acknowledgement lost after server commit');
          return result;
        },
        release(error?: Error) { releasedWith = error; client.release(error); },
      };
      return wrapped as unknown as PoolClient;
    },
  } as unknown as Pool;
  const apply: TenantEventApply = async (incoming, query) => {
    await query(`INSERT INTO foundation.${table}(event_id,aggregate_id,aggregate_version) VALUES($1,$2,$3)`,
      [incoming.eventId,incoming.aggregateId,incoming.aggregateVersion]);
  };
  const uncertainConsumer = new PgTenantEventConsumer({ pool:uncertainCommitPool,consumerId,apply });
  await assert.rejects(uncertainConsumer.consume(message),/commit acknowledgement lost/);
  assert.ok(releasedWith instanceof Error,'an uncertain COMMIT connection must be evicted from the pool');
  assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM foundation.${table}`)).rows[0]?.count,1);
  assert.equal(Number((await fixture.pool.query('SELECT highest_version FROM foundation.event_consumer_watermark WHERE consumer_id=$1 AND aggregate_id=$2',
    [consumerId,aggregateId])).rows[0]?.highest_version),1);
  const retry = new PgTenantEventConsumer({ pool:fixture.pool,consumerId,apply });
  assert.equal(await retry.consume(message),'DUPLICATE');
});

test('event consumer waits for version gaps and applies aggregate events in order', async () => {
  const table = await createEffectTable();
  const aggregateId = `aggregate-${randomUUID()}`;
  const consumerId = `consumer-${table}`;
  const consumer = new PgTenantEventConsumer({ pool:fixture.pool,consumerId,apply:async (incoming,query) => {
    await query(`INSERT INTO foundation.${table}(event_id,aggregate_id,aggregate_version) VALUES($1,$2,$3)`,
      [incoming.eventId,incoming.aggregateId,incoming.aggregateVersion]);
  } });

  assert.equal(await consumer.consume(event(aggregateId,1)), 'APPLIED');
  await assert.rejects(consumer.consume(event(aggregateId,3)),/CONFLICT/);
  assert.equal(Number((await fixture.pool.query('SELECT highest_version FROM foundation.event_consumer_watermark WHERE consumer_id=$1 AND aggregate_id=$2',
    [consumerId,aggregateId])).rows[0]?.highest_version),1);
  assert.equal(await consumer.consume(event(aggregateId,2)), 'APPLIED');
  assert.equal(await consumer.consume(event(aggregateId,3)), 'APPLIED');
  assert.equal(await consumer.consume(event(aggregateId,1)), 'STALE');
  assert.equal((await fixture.pool.query(`SELECT array_agg(aggregate_version ORDER BY aggregate_version) AS versions FROM foundation.${table}`)).rows[0]?.versions.join(','),'1,2,3');
  assert.equal((await fixture.pool.query("SELECT disposition FROM foundation.event_consumer_inbox WHERE consumer_id=$1 AND disposition='STALE'",[consumerId])).rowCount,1);
});

test('reusing one event id for different content is an idempotency conflict', async () => {
  const table = await createEffectTable();
  const aggregateId = `aggregate-${randomUUID()}`;
  const message = event(aggregateId,1);
  const consumer = new PgTenantEventConsumer({ pool:fixture.pool,consumerId:`consumer-${table}`,apply:async (incoming,query) => {
    await query(`INSERT INTO foundation.${table}(event_id,aggregate_id,aggregate_version) VALUES($1,$2,$3)`,
      [incoming.eventId,incoming.aggregateId,incoming.aggregateVersion]);
  } });
  assert.equal(await consumer.consume(message),'APPLIED');
  await assert.rejects(consumer.consume({ ...message,occurredAt:'2026-11-20T00:00:01.000Z' }),/IDEMPOTENCY_CONFLICT/);
  assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM foundation.${table}`)).rows[0]?.count,1);
});

test('handler failure rolls back inbox and watermark so redelivery can apply', async () => {
  const table = await createEffectTable();
  const aggregateId = `aggregate-${randomUUID()}`;
  const consumerId = `consumer-${table}`;
  const message = event(aggregateId,1);
  const failing = new PgTenantEventConsumer({ pool:fixture.pool,consumerId,apply:async (_incoming,query) => {
    await query(`INSERT INTO foundation.${table}(event_id,aggregate_id,aggregate_version) VALUES($1,$2,1)`,[message.eventId,aggregateId]);
    throw new Error('injected handler failure');
  } });
  await assert.rejects(failing.consume(message),/injected handler failure/);
  assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM foundation.${table}`)).rows[0]?.count,0);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.event_consumer_inbox WHERE consumer_id=$1',[consumerId])).rows[0]?.count,0);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.event_consumer_watermark WHERE consumer_id=$1',[consumerId])).rows[0]?.count,0);

  const succeeding = new PgTenantEventConsumer({ pool:fixture.pool,consumerId,apply:async (incoming,query) => {
    await query(`INSERT INTO foundation.${table}(event_id,aggregate_id,aggregate_version) VALUES($1,$2,$3)`,
      [incoming.eventId,incoming.aggregateId,incoming.aggregateVersion]);
  } });
  assert.equal(await succeeding.consume(message),'APPLIED');
  assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM foundation.${table}`)).rows[0]?.count,1);
});

test('event handler cannot commit or roll back the consumer-owned transaction', async () => {
  const table = await createEffectTable();
  for (const control of ['COMMIT', 'ROLLBACK']) {
    const aggregateId = `aggregate-${randomUUID()}`;
    const consumerId = `consumer-${table}-${control.toLowerCase()}`;
    const message = event(aggregateId, 1);
    const escaped = new PgTenantEventConsumer({ pool: fixture.pool, consumerId, apply: async (incoming, query) => {
      await query(`INSERT INTO foundation.${table}(event_id,aggregate_id,aggregate_version) VALUES($1,$2,$3)`,
        [incoming.eventId, incoming.aggregateId, incoming.aggregateVersion]);
      await query(control);
    } });

    await assert.rejects(escaped.consume(message), /INVALID_INPUT/);
    assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM foundation.${table} WHERE aggregate_id=$1`, [aggregateId])).rows[0]?.count, 0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.event_consumer_inbox WHERE consumer_id=$1', [consumerId])).rows[0]?.count, 0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.event_consumer_watermark WHERE consumer_id=$1', [consumerId])).rows[0]?.count, 0);

    const retry = new PgTenantEventConsumer({ pool: fixture.pool, consumerId, apply: async (incoming, query) => {
      await query(`INSERT INTO foundation.${table}(event_id,aggregate_id,aggregate_version) VALUES($1,$2,$3)`,
        [incoming.eventId, incoming.aggregateId, incoming.aggregateVersion]);
    } });
    assert.equal(await retry.consume(message), 'APPLIED');
    assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM foundation.${table} WHERE aggregate_id=$1`, [aggregateId])).rows[0]?.count, 1);
  }
});
