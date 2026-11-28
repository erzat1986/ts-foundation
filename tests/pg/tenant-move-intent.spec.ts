import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { TenantError } from '@ts-foundation/tenant-core';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { TREE_LOCK } from '../../packages/tenant-postgres/src/tree-lock.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const factory = new TenantContextFactory({ async verify() {
  return { subjectId: 'move-owner', sessionRef: 'move-session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z' };
} }, { async assertCanSelect() {} });
const actor = await factory.create('synthetic-test-identity', 'move-source');
const barrier = new PgSecurityBarrier(fixture.pool);

function moveTarget(targetId: string, expectedVersion: number, sourceParentId: string, newParentId: string,
  targetVersion: number, treeVersion: number, planHash: string) {
  return { kind: 'TENANT' as const, targetId, expectedVersion, intentOperation: 'SUBTREE_MOVE' as const,
    moveCommand: { sourceParentId, sourceVersion: expectedVersion, newParentId, planHash, targetVersion, treeVersion,
      evaluatedAt: new Date().toISOString(), grantVersions: [], addedDelta: [], removedDelta: [] } };
}

test('T14 persists move command atomically with TENANT intent and passes intent id on resume', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('move-source','move-old-parent','source','ACTIVE','READY','SHARED',3),('move-old-parent',NULL,'old','ACTIVE','READY','SHARED',2),('move-new-parent',NULL,'new','ACTIVE','READY','SHARED',4)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('move-source','move-source',0),('move-old-parent','move-old-parent',0),('move-old-parent','move-source',1),('move-new-parent','move-new-parent',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  const target = moveTarget('move-source',3,'move-old-parent','move-new-parent',4,treeVersion,'a'.repeat(64));
  let persistedId = '';
  const ticket = await barrier.prepare(actor, target, async () => {}, async (query, _target, intentId) => {
    persistedId = intentId;
    await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [
      intentId, 'move-old-parent', 'move-new-parent', 'a'.repeat(64), 3, 4, treeVersion, '[]', '[]', '[]',
    ]);
  });
  assert.equal(persistedId, ticket.id);
  assert.deepEqual((await fixture.pool.query('SELECT intent_id,new_parent_id,plan_hash FROM foundation.tenant_move_command WHERE intent_id=$1', [ticket.id])).rows[0], {
    intent_id: ticket.id, new_parent_id: 'move-new-parent', plan_hash: 'a'.repeat(64),
  });
  let resumedId = '';
  const status = await barrier.finish(actor, ticket.id, async (_query, _target, intentId) => {
    resumedId = intentId;
  }, async (query, _target, intentId) => {
    assert.equal(intentId, ticket.id);
    const command = await query<{ new_parent_id: string }>('SELECT new_parent_id FROM foundation.tenant_move_command WHERE intent_id=$1', [intentId]);
    await query('UPDATE foundation.tenant SET parent_id=$1,version=version+1 WHERE id=$2', [command.rows[0]!.new_parent_id, 'move-source']);
  });
  assert.equal(resumedId, ticket.id);
  assert.equal(status, 'COMPLETE');
  assert.equal((await fixture.pool.query('SELECT parent_id,version FROM foundation.tenant WHERE id=$1', ['move-source'])).rows[0]!.parent_id, 'move-new-parent');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [ticket.id])).rows[0]!.state, 'COMPLETE');
  let terminalAuthCalled = false;
  const repeatedStatus = await barrier.finish(actor, ticket.id, async () => { terminalAuthCalled = true; throw new Error('terminal intent must not reauthorize'); }, async () => {
    throw new Error('terminal intent must not mutate again');
  });
  assert.equal(repeatedStatus, 'COMPLETE');
  assert.equal(terminalAuthCalled, false);
});

test('T14 holds the persisted move command snapshot stable through authorization and mutation', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('locked-source','locked-old','source','ACTIVE','READY','SHARED',1),('locked-old',NULL,'old','ACTIVE','READY','SHARED',1),('locked-new',NULL,'new','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('locked-source','locked-source',0),('locked-old','locked-old',0),('locked-old','locked-source',1),('locked-new','locked-new',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  const ticket = await barrier.prepare(actor, moveTarget('locked-source',1,'locked-old','locked-new',1,treeVersion,'f'.repeat(64)), async () => {}, async (query, _target, intentId) => {
    await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [intentId, 'locked-old', 'locked-new', 'f'.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]']);
  });
  let enterAuthorization!: () => void;
  const authorizationEntered = new Promise<void>(resolve => { enterAuthorization = resolve; });
  let resumeAuthorization!: () => void;
  const authorizationGate = new Promise<void>(resolve => { resumeAuthorization = resolve; });
  const finish = barrier.finish(actor, ticket.id, async (_query, target) => {
    if (target.kind !== 'TENANT') throw new Error('move command snapshot requires TENANT target');
    assert.equal(target.moveCommand?.planHash, 'f'.repeat(64));
    enterAuthorization();
    await authorizationGate;
  }, async () => {});
  await authorizationEntered;
  const writer = await fixture.pool.connect();
  try {
    let updateSettled = false;
    const concurrentUpdate = writer.query('UPDATE foundation.tenant_move_command SET plan_hash=$2 WHERE intent_id=$1', [ticket.id, 'e'.repeat(64)])
      .then(() => { updateSettled = true; return { ok: true as const }; }, error => { updateSettled = true; return { ok: false as const, error }; });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(updateSettled, false, 'the command row must stay locked while authorization uses its snapshot');
    resumeAuthorization();
    assert.equal(await finish, 'COMPLETE');
    const updateResult = await concurrentUpdate;
    assert.equal(updateResult.ok, false);
    if (!updateResult.ok) assert.match(String(updateResult.error), /authorization snapshot is immutable/i);
  } finally {
    resumeAuthorization();
    writer.release();
    await finish.catch(() => {});
  }
});

test('T14 rolls back the security intent when durable move command insertion fails', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('rollback-source','rollback-parent','source','ACTIVE','READY','SHARED',1),('rollback-parent',NULL,'parent','ACTIVE','READY','SHARED',1),('rollback-new',NULL,'new','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('rollback-source','rollback-source',0),('rollback-parent','rollback-parent',0),('rollback-parent','rollback-source',1),('rollback-new','rollback-new',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  const target = moveTarget('rollback-source',1,'rollback-parent','rollback-new',1,treeVersion,'b'.repeat(64));
  let failedIntentId = '';
  await assert.rejects(barrier.prepare(actor, target, async () => {}, async (query, _target, intentId) => {
    failedIntentId = intentId;
    await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [
      intentId, 'rollback-parent', 'rollback-new', 'b'.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]',
    ]);
    throw new Error('command-write-failed');
  }), /command-write-failed/);
  assert.ok(failedIntentId);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.security_intent WHERE id=$1', [failedIntentId])).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_move_command WHERE intent_id=$1', [failedIntentId])).rows[0]!.n, 0);
});

test('T14 database prevents removing the durable command from a SUBTREE_MOVE intent', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('missing-command-source','missing-command-old','source','ACTIVE','READY','SHARED',1),('missing-command-old',NULL,'old','ACTIVE','READY','SHARED',1),('missing-command-new',NULL,'new','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('missing-command-source','missing-command-source',0),('missing-command-old','missing-command-old',0),('missing-command-old','missing-command-source',1),('missing-command-new','missing-command-new',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  const target = moveTarget('missing-command-source',1,'missing-command-old','missing-command-new',1,treeVersion,'c'.repeat(64));
  const ticket = await barrier.prepare(actor, target, async () => {}, async (query, _persisted, intentId) => {
    await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [intentId, 'missing-command-old', 'missing-command-new', 'c'.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]']);
  });
  await assert.rejects(fixture.pool.query('DELETE FROM foundation.tenant_move_command WHERE intent_id=$1', [ticket.id]), /must match SUBTREE_MOVE intent/i);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_move_command WHERE intent_id=$1', [ticket.id])).rows[0]!.n, 1);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [ticket.id])).rows[0]!.state, 'PENDING');
});

test('T14 deferred consistency rejects reassigning a move command to another intent', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('reassign-source-a','reassign-old-a','source-a','ACTIVE','READY','SHARED',1),('reassign-old-a',NULL,'old-a','ACTIVE','READY','SHARED',1),('reassign-target-a',NULL,'target-a','ACTIVE','READY','SHARED',1),('reassign-source-b','reassign-old-b','source-b','ACTIVE','READY','SHARED',1),('reassign-old-b',NULL,'old-b','ACTIVE','READY','SHARED',1),('reassign-target-b',NULL,'target-b','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('reassign-source-a','reassign-source-a',0),('reassign-old-a','reassign-old-a',0),('reassign-old-a','reassign-source-a',1),('reassign-target-a','reassign-target-a',0),('reassign-source-b','reassign-source-b',0),('reassign-old-b','reassign-old-b',0),('reassign-old-b','reassign-source-b',1),('reassign-target-b','reassign-target-b',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  const createMove = (source: string, oldParent: string, newParent: string, hash: string) => barrier.prepare(actor,
    moveTarget(source,1,oldParent,newParent,1,treeVersion,hash.repeat(64)), async () => {}, async (query, _target, intentId) => {
      await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [intentId, oldParent, newParent, hash.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]']);
    });
  const [first, second] = await Promise.all([
    createMove('reassign-source-a', 'reassign-old-a', 'reassign-target-a', 'a'),
    createMove('reassign-source-b', 'reassign-old-b', 'reassign-target-b', 'b'),
  ]);
  const client = await fixture.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM foundation.tenant_move_command WHERE intent_id=$1', [second.id]);
    await assert.rejects(client.query('UPDATE foundation.tenant_move_command SET intent_id=$2 WHERE intent_id=$1', [first.id, second.id]), /tenant move command source snapshot is stale/i);
    await client.query('ROLLBACK');
  } finally { client.release(); }
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_move_command WHERE intent_id=ANY($1::uuid[])', [[first.id, second.id]])).rows[0]!.n, 2);
});

test('T14 security intent authorization snapshot fields are immutable', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('immutable-target',NULL,'immutable','ACTIVE','READY','SHARED',1)");
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'immutable-target', expectedVersion: 1 }, async () => {});
  for (const [column, value] of [['operation', 'OTHER'], ['target_id', 'other-target'], ['expected_version', 2],
    ['actor_subject_id', 'replacement-actor'], ['actor_session_ref', 'replacement-session']] as const) {
    await assert.rejects(fixture.pool.query('UPDATE foundation.security_intent SET ' + column + '=$1 WHERE id=$2', [value, ticket.id]), /authorization snapshot is immutable/i);
  }
  assert.deepEqual((await fixture.pool.query('SELECT kind,operation,target_id,expected_version FROM foundation.security_intent WHERE id=$1', [ticket.id])).rows[0], {
    kind: 'TENANT', operation: null, target_id: 'immutable-target', expected_version: 1,
  });
});

test('T14 move command snapshot waits for concurrent tree mutation and rejects the stale tree version', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('race-source','race-old','source','ACTIVE','READY','SHARED',1),('race-old',NULL,'old','ACTIVE','READY','SHARED',1),('race-target',NULL,'target','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('race-source','race-source',0),('race-old','race-old',0),('race-old','race-source',1),('race-target','race-target',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  const treeWriter = await fixture.pool.connect();
  try {
    await treeWriter.query('BEGIN');
    await treeWriter.query('SELECT pg_advisory_xact_lock(73001,1)');
    await treeWriter.query('UPDATE foundation.tree_version SET version=version+1 WHERE singleton');
    let prepareSettled = false;
    let markInsertStarted!: () => void;
    const insertStarted = new Promise<void>(resolve => { markInsertStarted = resolve; });
    const prepare = barrier.prepare(actor, moveTarget('race-source',1,'race-old','race-target',1,treeVersion,'f'.repeat(64)), async () => {}, async (query, _target, intentId) => {
      markInsertStarted();
      await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [intentId, 'race-old', 'race-target', 'f'.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]']);
    }).then(value => { prepareSettled = true; return value; });
    await insertStarted;
    let waitState: { wait_event_type: string | null; wait_event: string | null } | undefined;
    for (let attempt = 0; attempt < 20 && !waitState; attempt++) {
      const result = await fixture.pool.query<{ wait_event_type: string | null; wait_event: string | null }>("SELECT wait_event_type,wait_event FROM pg_stat_activity WHERE datname=current_database() AND state='active' AND query LIKE 'INSERT INTO foundation.tenant_move_command%' ORDER BY pid DESC LIMIT 1");
      waitState = result.rows[0];
      if (!waitState) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(waitState?.wait_event_type, 'Lock', 'command validation must block behind the active tree transaction');
    assert.equal(waitState?.wait_event, 'advisory');
    assert.equal(prepareSettled, false);
    await treeWriter.query('COMMIT');
    await assert.rejects(prepare, /tree snapshot is stale|target is inside the moved subtree/i);
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='race-source'")).rows[0]!.n, 0);
  } finally {
    await treeWriter.query('ROLLBACK').catch(() => {});
    treeWriter.release();
  }
});

test('T14 SQL snapshot guard uses the shared tenant tree advisory lock key', async () => {
  const migration = await readFile(new URL('../../packages/tenant-postgres/migrations/014-tenant-move-command-invariant.sql', import.meta.url), 'utf8');
  const lock = migration.match(/pg_advisory_xact_lock\((\d+),\s*(\d+)\)/);
  assert.ok(lock);
  assert.deepEqual([Number(lock[1]), Number(lock[2])], TREE_LOCK);
});

test('M19 move index upgrade preserves duplicate historical intents and removes uniqueness', async () => {
  const legacy = await createPgFixture('046-tenant-move-preview.sql');
  try {
    const legacyBarrier = new PgSecurityBarrier(legacy.pool);
    await legacy.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('duplicate-source','duplicate-old','source','ACTIVE','READY','SHARED',3),('duplicate-old',NULL,'old','ACTIVE','READY','SHARED',2),('duplicate-new',NULL,'new','ACTIVE','READY','SHARED',4)");
    await legacy.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('duplicate-source','duplicate-source',0),('duplicate-old','duplicate-old',0),('duplicate-old','duplicate-source',1),('duplicate-new','duplicate-new',0)");
    const treeVersion = (await legacy.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
    const target = moveTarget('duplicate-source',3,'duplicate-old','duplicate-new',4,treeVersion,'9'.repeat(64));
    const persist = async (query: Parameters<NonNullable<Parameters<typeof barrier.prepare>[3]>>[0], intentId: string) => {
      await query(
        'INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [intentId,'duplicate-old','duplicate-new','9'.repeat(64),3,4,treeVersion,'[]','[]','[]'],
      );
    };
    const first = await legacyBarrier.prepare(actor,target,async()=>{},(query,_target,intentId)=>persist(query,intentId));
    const second = await legacyBarrier.prepare(actor,target,async()=>{},(query,_target,intentId)=>persist(query,intentId));

    await legacy.pool.query(readFileSync('packages/tenant-postgres/migrations/046-tenant-move-preview.sql','utf8'));
    await legacy.pool.query(readFileSync('packages/tenant-postgres/migrations/062-tenant-move-plan-index-nonunique.sql','utf8'));

    assert.deepEqual((await legacy.pool.query<{ intent_id:string }>(`SELECT intent_id FROM foundation.tenant_move_command
      WHERE intent_id=ANY($1::uuid[]) ORDER BY intent_id`,[[first.id,second.id]])).rows,
      [{intent_id:first.id},{intent_id:second.id}].sort((a,b)=>a.intent_id.localeCompare(b.intent_id)));
    const index = (await legacy.pool.query<{ indexdef:string }>(`SELECT indexdef FROM pg_indexes
      WHERE schemaname='foundation' AND tablename='tenant_move_command' AND indexname='tenant_move_command_plan_version_idx'`)).rows[0];
    assert.match(index?.indexdef ?? '', /^CREATE INDEX /i);
    assert.doesNotMatch(index?.indexdef ?? '', /^CREATE UNIQUE INDEX /i);
  } finally { await legacy.close(); }
});

test('M19 forward move-index migration removes an already installed unique index', async () => {
  const migration = readFileSync('packages/tenant-postgres/migrations/062-tenant-move-plan-index-nonunique.sql','utf8');
  await fixture.pool.query('CREATE UNIQUE INDEX tenant_move_command_plan_version_uq ON foundation.tenant_move_command(plan_hash,source_version)');
  await fixture.pool.query(migration);
  const indexes = (await fixture.pool.query<{ indexname:string; indexdef:string }>(`SELECT indexname,indexdef FROM pg_indexes
    WHERE schemaname='foundation' AND tablename='tenant_move_command' AND indexname IN
      ('tenant_move_command_plan_version_uq','tenant_move_command_plan_version_idx') ORDER BY indexname`)).rows;
  assert.deepEqual(indexes.map(row=>row.indexname),['tenant_move_command_plan_version_idx']);
  assert.match(indexes[0]!.indexdef,/^CREATE INDEX /i);
});

test('T14 database rejects a move command attached to an ordinary TENANT intent', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('ordinary-intent-source','ordinary-intent-parent','source','ACTIVE','READY','SHARED',1),('ordinary-intent-parent',NULL,'parent','ACTIVE','READY','SHARED',1),('ordinary-intent-target',NULL,'target','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('ordinary-intent-source','ordinary-intent-source',0),('ordinary-intent-parent','ordinary-intent-parent',0),('ordinary-intent-parent','ordinary-intent-source',1),('ordinary-intent-target','ordinary-intent-target',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'ordinary-intent-source', expectedVersion: 1 }, async () => {});
  await assert.rejects(fixture.pool.query(
    'INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [ticket.id, 'ordinary-intent-parent', 'ordinary-intent-target', 'd'.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]']), /must match SUBTREE_MOVE intent/i);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_move_command WHERE intent_id=$1', [ticket.id])).rows[0]!.n, 0);
});

test('T14 security barrier rejects a persisted-operation mismatch before acquiring a database connection', async () => {
  await assert.rejects(barrier.prepare(actor,
    moveTarget('resolver-source', 1, 'resolver-old', 'resolver-new', 1, 1, 'f'.repeat(64)),
    async () => {}, async () => {}, 'TENANT_PURGE'),
  error => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('T14 database rejects a no-op parent snapshot in a move command', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('noop-source','noop-parent','source','ACTIVE','READY','SHARED',1),('noop-parent',NULL,'parent','ACTIVE','READY','SHARED',1),('noop-target',NULL,'target','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('noop-source','noop-source',0),('noop-parent','noop-parent',0),('noop-parent','noop-source',1),('noop-target','noop-target',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  await assert.rejects(barrier.prepare(actor, moveTarget('noop-source',1,'noop-parent','noop-target',1,treeVersion,'e'.repeat(64)), async () => {}, async (query, _target, intentId) => {
    await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [intentId, 'noop-parent', 'noop-parent', 'e'.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]']);
  }), /source_parent_id<>new_parent_id|distinct_parents/i);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='noop-source'")).rows[0]!.n, 0);
});

test('T14 database snapshot trigger rejects a destination inside the moved subtree', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('guard-source','guard-old','source','ACTIVE','READY','SHARED',1),('guard-old',NULL,'old','ACTIVE','READY','SHARED',1),('guard-child','guard-source','child','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('guard-source','guard-source',0),('guard-old','guard-old',0),('guard-child','guard-child',0),('guard-old','guard-source',1),('guard-source','guard-child',1),('guard-old','guard-child',2)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  await assert.rejects(barrier.prepare(actor, moveTarget('guard-source',1,'guard-old','guard-child',1,treeVersion,'a'.repeat(64)), async () => {}, async (query, _target, intentId) => {
    await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [intentId, 'guard-old', 'guard-child', 'a'.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]']);
  }), /target is inside the moved subtree/i);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='guard-source'")).rows[0]!.n, 0);
});

test('T14 deleting a security intent cascades its durable move command', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('cascade-source','cascade-old','source','ACTIVE','READY','SHARED',1),('cascade-old',NULL,'old','ACTIVE','READY','SHARED',1),('cascade-new',NULL,'new','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('cascade-source','cascade-source',0),('cascade-old','cascade-old',0),('cascade-old','cascade-source',1),('cascade-new','cascade-new',0)");
  const treeVersion = (await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version;
  const ticket = await barrier.prepare(actor, moveTarget('cascade-source',1,'cascade-old','cascade-new',1,treeVersion,'d'.repeat(64)), async () => {}, async (query, _target, intentId) => {
    await query('INSERT INTO foundation.tenant_move_command(intent_id,source_parent_id,new_parent_id,plan_hash,source_version,target_version,tree_version,grant_versions,added_delta,removed_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [intentId, 'cascade-old', 'cascade-new', 'd'.repeat(64), 1, 1, treeVersion, '[]', '[]', '[]']);
  });
  await fixture.pool.query('DELETE FROM foundation.security_intent WHERE id=$1', [ticket.id]);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_move_command WHERE intent_id=$1', [ticket.id])).rows[0]!.n, 0);
});
