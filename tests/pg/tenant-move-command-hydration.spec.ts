import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { TenantSecurityTarget } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgSecurityChangeCoordinator } from '../../packages/tenant-postgres/src/security-change-coordinator.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const actor = await new TenantContextFactory({ async verify() {
  return { subjectId: 'move-command-actor', sessionRef: 'move-command-session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z' };
} }, { async assertCanSelect() {} }).create('synthetic-test-identity', 'move-source');

test('TENANT move command is persisted and hydrated; completed resume skips authorization and mutation', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('move-source','move-old-parent','source','ACTIVE','READY','SHARED',3),('move-old-parent',NULL,'old','ACTIVE','READY','SHARED',2),('move-new-parent',NULL,'new','ACTIVE','READY','SHARED',4)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('move-source','move-source',0),('move-old-parent','move-old-parent',0),('move-old-parent','move-source',1),('move-new-parent','move-new-parent',0)");
  const treeVersion = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version);
  const moveCommand = {
    sourceParentId: 'move-old-parent', sourceVersion: 3, newParentId: 'move-new-parent', planHash: 'a'.repeat(64), targetVersion: 4, treeVersion, evaluatedAt: '2026-01-01T00:00:00.000Z',
    grantVersions: [{ id: 'grant-1', version: 7 }],
    addedDelta: [{ grantId: 'grant-1', subjectId: 'reader', resource: 'reports', action: 'read', movedTarget: 'move-source' }],
    removedDelta: [],
  };
  const target = { kind: 'TENANT' as const, targetId: 'move-source', expectedVersion: 3, moveCommand };
  const seen: unknown[] = [];
  const coordinator = new PgSecurityChangeCoordinator(fixture.pool);
  const intentCountBeforeInvalid = Number((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.security_intent')).rows[0]!.count);
  await assert.rejects(coordinator.run(actor, { ...target, moveCommand: { ...moveCommand,
    grantVersions: [...moveCommand.grantVersions, { id: 'grant-1', version: 8 }] } }, async () => {}, async () => 'unexpected'), /INVALID_INPUT/);
  assert.equal(Number((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.security_intent')).rows[0]!.count), intentCountBeforeInvalid);
  const result = await coordinator.run(actor, target, async (_tx, persisted) => { seen.push(persisted); }, async () => 'done');
  assert.equal(result.status, 'COMPLETE');
  assert.deepEqual(seen[0], target);
  assert.equal((seen[1] as TenantSecurityTarget).intentState, 'PENDING');
  assert.equal((seen[1] as TenantSecurityTarget).intentOperation, 'SUBTREE_MOVE');
  assert.deepEqual((seen[1] as TenantSecurityTarget).moveCommand, moveCommand);
  const stored = await fixture.pool.query<{ source_parent_id: string; new_parent_id: string; plan_hash: string; evaluated_at: Date; grant_versions: unknown; added_delta: unknown }>(
    'SELECT source_parent_id,new_parent_id,plan_hash,evaluated_at,grant_versions,added_delta FROM foundation.tenant_move_command WHERE intent_id=$1', [result.intentId]);
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0]!.new_parent_id, moveCommand.newParentId);
  assert.equal(stored.rows[0]!.plan_hash, moveCommand.planHash);
  assert.equal(stored.rows[0]!.evaluated_at.toISOString(), moveCommand.evaluatedAt);
  assert.deepEqual(stored.rows[0]!.grant_versions, moveCommand.grantVersions);
  assert.deepEqual(stored.rows[0]!.added_delta, moveCommand.addedDelta);
  await assert.rejects(fixture.pool.query('UPDATE foundation.tenant_move_command SET source_parent_id=NULL WHERE intent_id=$1', [result.intentId]), /authorization snapshot is immutable|source snapshot is stale/i);

  const resumed: unknown[] = [];
  let terminalMutationCalled = false;
  const resumedResult = await new PgSecurityChangeCoordinator(fixture.pool).resume(actor, result.intentId, 'TENANT', async (_tx, persisted) => { resumed.push(persisted); }, async () => { terminalMutationCalled = true; return 'unexpected'; });
  assert.equal(resumedResult.status, 'COMPLETE');
  assert.equal(resumed.length, 0);
  assert.equal(terminalMutationCalled, false);
  await assert.rejects(new PgSecurityChangeCoordinator(fixture.pool).resume(actor, result.intentId, 'SESSION', async () => {}, async () => 'wrong-kind'), /INVALID_INPUT/);
  await assert.rejects(fixture.pool.query('UPDATE foundation.tenant_move_command SET source_version=source_version+1 WHERE intent_id=$1', [result.intentId]), /authorization snapshot is immutable|source snapshot is stale/i);

  // 仅为恢复路径负向测试绕过不可变触发器，模拟持久化快照损坏。
  await fixture.pool.query("UPDATE foundation.security_intent SET state='PENDING' WHERE id=$1", [result.intentId]);
  await fixture.pool.query('ALTER TABLE foundation.tenant_move_command DISABLE TRIGGER tenant_move_command_snapshot_immutable');
  const setDeltaLengths = (added: number, removed: number) => fixture.pool.query(`
    UPDATE foundation.tenant_move_command SET
      added_delta=(SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1,$2::int)),
      removed_delta=(SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1,$3::int))
    WHERE intent_id=$1`, [result.intentId, added, removed]);
  assert.equal((await setDeltaLengths(25_000, 25_000)).rowCount, 1);
  await assert.rejects(setDeltaLengths(25_000, 25_001), { code: '23514', constraint: 'tenant_move_command_grant_delta_limit' });
  const setGrantVersionCount = (count: number) => fixture.pool.query(`
    UPDATE foundation.tenant_move_command SET
      grant_versions=(SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1,$2::int))
    WHERE intent_id=$1`, [result.intentId, count]);
  assert.equal((await setGrantVersionCount(50_000)).rowCount, 1);
  await assert.rejects(setGrantVersionCount(50_001), { code: '23514', constraint: 'tenant_move_command_grant_version_limit' });
  await fixture.pool.query('UPDATE foundation.tenant_move_command SET grant_versions=$2::jsonb WHERE intent_id=$1',
    [result.intentId, JSON.stringify(moveCommand.grantVersions)]);
  await fixture.pool.query('UPDATE foundation.tenant_move_command SET added_delta=$2::jsonb,removed_delta=$3::jsonb WHERE intent_id=$1',
    [result.intentId, JSON.stringify(moveCommand.addedDelta), JSON.stringify(moveCommand.removedDelta)]);
  await fixture.pool.query('UPDATE foundation.tenant_move_command SET removed_delta=added_delta WHERE intent_id=$1', [result.intentId]);
  await fixture.pool.query('ALTER TABLE foundation.tenant_move_command ENABLE TRIGGER tenant_move_command_snapshot_immutable');
  let corruptAuthorizationCalled = false;
  let corruptMutationCalled = false;
  await assert.rejects(new PgSecurityChangeCoordinator(fixture.pool).resume(actor, result.intentId, 'TENANT', async () => { corruptAuthorizationCalled = true; }, async () => { corruptMutationCalled = true; return 'bad'; }), /INVALID_TREE/);
  assert.equal(corruptAuthorizationCalled, false);
  assert.equal(corruptMutationCalled, false);
});
