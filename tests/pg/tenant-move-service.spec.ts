import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TenantError, TenantMoveService, type TransactionScope } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgBusinessPermitService, PgTenantMoveApiService } from '@ts-foundation/tenant-postgres';
import { PgSecurityChangeCoordinator } from '../../packages/tenant-postgres/src/security-change-coordinator.js';
import { PgAccessGrantAdministrationService } from '../../packages/tenant-postgres/src/business-grant-administration-service.js';
import { PgSessionIdentityAdapter } from '../../packages/tenant-postgres/src/identity-adapter.js';
import { TenantMovePlanHasher } from '../../packages/tenant-postgres/src/tenant-move-plan-hasher.js';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/uow.js';
import { PgConfigNodeService } from '../../packages/tenant-postgres/src/config-node-service.js';
import { createTenantConfigApiHandlers } from '../../packages/tenant-postgres/src/tenant-api-handlers.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const sessions = new PgSessionIdentityAdapter(fixture.pool);
await sessions.registerSubject('move-service-actor');
const credential = await sessions.issueSession('move-service-actor', 600_000);
const actor = await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(credential, 'old-root');
let eventId = 0;

async function seed(prefix: string): Promise<void> {
  await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [`${prefix}-reader`]);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,NULL,'old','ACTIVE','READY','SHARED',1),($2,NULL,'new','ACTIVE','READY','SHARED',1),($3,$1,'source','ACTIVE','READY','SHARED',1),($4,$3,'child','ACTIVE','READY','SHARED',1)", [`${prefix}-old`, `${prefix}-new`, `${prefix}-source`, `${prefix}-child`]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($2,$2,0),($3,$3,0),($4,$4,0),($1,$3,1),($1,$4,2),($3,$4,1)', [`${prefix}-old`, `${prefix}-new`, `${prefix}-source`, `${prefix}-child`]);
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['read'],true,'2025-01-01T00:00:00Z','2027-01-01T00:00:00Z','ACTIVE',2,$2)", [`${prefix}-grant`, `${prefix}-reader`, `${prefix}-new`]);
}

function service(allowExpansion: boolean, canManage: (tenantId: string) => boolean = () => true, maxDepth = 64,
  onApproval: (input: { readonly planHash: string; readonly added: readonly { readonly grantId: string; readonly subjectId: string; readonly resource: string; readonly action: string; readonly movedTarget: string }[] }) => void | Promise<void> = () => {},
  maxGrantDeltaEntries?: number): TenantMoveService {
  return new TenantMoveService({
    uow: new PgUnitOfWork(fixture.pool),
    authorization: { async checkManagement(_actor, tenantId) { if (!canManage(tenantId)) throw new TenantError('FORBIDDEN'); } },
    hasher: new TenantMovePlanHasher(),
    clock: { now: () => new Date().toISOString() },
    securityChanges: new PgSecurityChangeCoordinator(fixture.pool),
    grantExpansionApproval: { async assertGrantExpansionPreapproved(_actor, input) { await onApproval(input); if (!allowExpansion) throw new TenantError('FORBIDDEN'); } },
    nextId: () => `move-audit-${++eventId}`,
    maxDepth,
    ...(maxGrantDeltaEntries === undefined ? {} : { maxGrantDeltaEntries }),
  });
}

async function assertClosureMatchesParents(ids: readonly string[]): Promise<void> {
  const tenants=await fixture.pool.query<{id:string;parent_id:string|null}>(
    'SELECT id,parent_id FROM foundation.tenant WHERE id=ANY($1::text[])',[ids]);
  assert.equal(tenants.rows.length,ids.length,'tree moves must preserve every tenant');
  const parents=new Map(tenants.rows.map(row=>[row.id,row.parent_id]));
  const expected:[string,string,number][]=[];
  for(const descendant of ids){
    let ancestor:string|null=descendant; let depth=0; const visited=new Set<string>();
    while(ancestor!==null){
      assert.equal(visited.has(ancestor),false,`parent cycle at ${ancestor}`);
      visited.add(ancestor);
      assert.equal(parents.has(ancestor),true,`parent ${ancestor} is outside the expected tree`);
      expected.push([ancestor,descendant,depth++]);
      ancestor=parents.get(ancestor)!;
    }
  }
  const actual=(await fixture.pool.query<{ancestor_id:string;descendant_id:string;depth:number}>(
    'SELECT ancestor_id,descendant_id,depth::int AS depth FROM foundation.tenant_closure WHERE descendant_id=ANY($1::text[])',[ids])).rows
    .map(row=>[row.ancestor_id,row.descendant_id,row.depth] as [string,string,number]);
  const sort=(rows:[string,string,number][])=>rows.sort((a,b)=>a[1].localeCompare(b[1])||a[2]-b[2]||a[0].localeCompare(b[0]));
  assert.deepEqual(sort(actual),sort(expected),'closure edges must exactly match the authoritative parent links');
}

test('denied descendant grant expansion leaves a durable BLOCKED_AUTH intent and no partial move', async () => {
  await seed('denied');
  const moves = service(false);
  const plan = await moves.preview(actor, { sourceId: 'denied-source', newParentId: 'denied-new' });
  assert.equal(plan.grantDelta.added.length, 2);
  await assert.rejects(moves.execute(actor, plan, plan.planHash), (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.security_intent WHERE target_id='denied-source'")).rows[0]!.state, 'BLOCKED_AUTH');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='denied-source'")).rows[0]!.parent_id, 'denied-old');
});

test('execute verifies the full confirmed plan and rejects caller edits to closure mutations', async () => {
  await seed('tampered-plan');
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'tampered-plan-source', newParentId: 'tampered-plan-new' });
  const tampered = { ...plan, movedTenantIds: [], closureDelta: { remove: [], add: [] } };

  await assert.rejects(moves.execute(actor, tampered, plan.planHash), (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  await assert.rejects(moves.execute(actor, { ...plan, evaluatedAt: '2025-12-31T23:59:59.999Z' }, plan.planHash),
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='tampered-plan-source'")).rows[0]!.parent_id, 'tampered-plan-old');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='tampered-plan-source'")).rows[0]!.n, 0);
});

test('grant expansion approval is checked once after the durable move intent exists', async () => {
  await seed('approval-once');
  let approvals = 0;
  let intentExistsAtApproval = false;
  let approvedInput: { readonly planHash: string; readonly added: readonly { readonly grantId: string; readonly subjectId: string; readonly resource: string; readonly action: string; readonly movedTarget: string }[] } | undefined;
  const moves = service(true, () => true, 64, async input => {
    approvals += 1;
    approvedInput = input;
    const result = await fixture.pool.query("SELECT state FROM foundation.security_intent WHERE target_id='approval-once-source'");
    intentExistsAtApproval = result.rows[0]?.state === 'PENDING';
  });
  const plan = await moves.preview(actor, { sourceId: 'approval-once-source', newParentId: 'approval-once-new' });
  const result = await moves.execute(actor, plan, plan.planHash);

  assert.equal(result.status, 'COMPLETE');
  assert.equal(approvals, 1);
  assert.equal(intentExistsAtApproval, true);
  assert.deepEqual(approvedInput, { planHash: plan.planHash, added: plan.grantDelta.added });
});

test('preview requires management of both the source parent and destination', async () => {
  for (const [prefix, deniedTenant] of [['deny-source', 'deny-source-old'], ['deny-target', 'deny-target-new']] as const) {
    await seed(prefix);
    const moves = service(true, tenantId => tenantId !== deniedTenant);
    await assert.rejects(moves.preview(actor, { sourceId: `${prefix}-source`, newParentId: `${prefix}-new` }),
      (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
    assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id=$1", [`${prefix}-source`])).rows[0]!.parent_id, `${prefix}-old`);
  }
});

test('move plan snapshots effective configuration sources and SUBTREE administrator scope changes', async () => {
  await seed('impact');
  for (const tenantId of ['impact-old', 'impact-new']) {
    await fixture.pool.query("INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES($1,'TENANT',$2,1)", [`TENANT:${tenantId}`, tenantId]);
    await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES($1,$2,NULL,'GROUP','app','a','ACTIVE',1)", [`${tenantId}-group`, `TENANT:${tenantId}`]);
  }
  await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting) VALUES ('impact-old-value','TENANT:impact-old','impact-old-group','VALUE','region','a','ACTIVE',2,'app','region','{\"mode\":\"SET\",\"value\":\"west\"}'::jsonb),('impact-new-value','TENANT:impact-new','impact-new-group','VALUE','region','a','ACTIVE',3,'app','region','{\"mode\":\"SET\",\"value\":\"east\"}'::jsonb)");
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('impact-old-admin','impact-reader','SUBTREE','impact-old',ARRAY['tenant:manage'],false,'ACTIVE',4),('impact-new-admin','impact-reader','SUBTREE','impact-new',ARRAY['tenant:manage'],false,'ACTIVE',5)");

  const plan = await service(true).preview(actor, { sourceId: 'impact-source', newParentId: 'impact-new' });

  assert.equal(plan.impact.configurationChanges.length, 2);
  assert.deepEqual(plan.impact.configurationChanges.map(change => [change.tenantId, change.before.tenantId, change.after.tenantId]), [
    ['impact-child', 'impact-old', 'impact-new'], ['impact-source', 'impact-old', 'impact-new'],
  ]);
  assert.deepEqual(plan.impact.administratorChanges.map(change => [change.grantId, change.direction, change.affectedTenantCount]), [
    ['impact-new-admin', 'EXPANDS', 2], ['impact-old-admin', 'CONTRACTS', 2],
  ]);
  assert.equal(JSON.stringify(plan.impact).includes('west'), false);
  assert.equal(JSON.stringify(plan.impact).includes('east'), false);
  const writer = await fixture.pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query("SELECT set_config('foundation.config_service_write','on',true)");
    await writer.query("UPDATE foundation.config_node SET setting='{\"mode\":\"SET\",\"value\":\"central\"}'::jsonb,version=version+1 WHERE id='impact-new-value'");
    await writer.query("UPDATE foundation.administrator SET actions=ARRAY['administrator:read'],version=version+1 WHERE id='impact-new-admin'");
    await writer.query('COMMIT');
  } catch (error) {
    await writer.query('ROLLBACK');
    throw error;
  } finally { writer.release(); }
  const refreshed = await service(true).preview(actor, { sourceId: 'impact-source', newParentId: 'impact-new' });
  assert.notEqual(refreshed.planHash, plan.planHash, 'config source version changes invalidate the confirmation hash');
  assert.equal(refreshed.impact.configurationChanges.find(change => change.tenantId === 'impact-child')?.after.version, 4,
    'the new preview must carry the updated effective source version');
  assert.deepEqual(refreshed.impact.administratorChanges.find(change => change.grantId === 'impact-new-admin')?.actions,
    ['administrator:read'], 'the new preview must show the current administrator action set');
  assert.equal(refreshed.impact.administratorChanges.find(change => change.grantId === 'impact-new-admin')?.version, 6);
  await assert.rejects(service(true).execute(actor, plan, plan.planHash),
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='impact-source'")).rows[0]!.parent_id, 'impact-old');

  const api = new PgTenantMoveApiService(fixture.pool, service(true), { now: () => new Date().toISOString() });
  const dto = await api.preview(actor, 'impact-source', 'impact-new', 'impact-preview-key', 'impact-preview-request');
  assert.equal(dto.configurationChanges.length, 2);
  assert.equal(dto.administratorChanges.length, 2);
  assert.equal(JSON.stringify(dto).includes('west'), false);
  assert.equal(JSON.stringify(dto).includes('east'), false);
  assert.equal(JSON.stringify(dto).includes('secretRef'), false);

});

test('T39 impact limits reject rather than returning a truncated move preview', async () => {
  const prefix = 'impact-limit';
  await seed(prefix);
  const api = new PgTenantMoveApiService(fixture.pool, service(true, undefined, 64, undefined, 1),
    { now: () => new Date().toISOString() });

  await assert.rejects(api.preview(actor, `${prefix}-source`, `${prefix}-new`, `${prefix}-key`, `${prefix}-request`),
    (error: unknown) => error instanceof TenantError && error.code === 'MOVE_LIMIT_EXCEEDED');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_move_preview WHERE source_tenant_id=$1',
    [`${prefix}-source`])).rows[0]?.n, 0, 'an over-limit impact must not persist a partial preview');
  assert.equal((await fixture.pool.query('SELECT parent_id FROM foundation.tenant WHERE id=$1', [`${prefix}-source`])).rows[0]?.parent_id,
    `${prefix}-old`, 'an over-limit impact must not move any tenant');
});

test('move preview persistence rejects tree or grant changes after the Core snapshot', async () => {
  for (const race of ['tree','grant'] as const) {
    const prefix = `preview-race-${race}`;
    await seed(prefix);
    const moves = service(true);
    const createPlan = moves.preview.bind(moves);
    const staleMoves = Object.create(moves) as TenantMoveService;
    staleMoves.preview = async (...args: Parameters<TenantMoveService['preview']>) => {
      const plan = await createPlan(...args);
      if (race === 'tree') {
        await fixture.pool.query('UPDATE foundation.tree_version SET version=version+1 WHERE singleton=true');
      } else {
        await fixture.pool.query(`INSERT INTO foundation.access_grant
          (id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by)
          VALUES($1,$2,$3,'reports',ARRAY['read'],true,'2025-01-01T00:00:00Z','2027-01-01T00:00:00Z','ACTIVE',1,$2)`,
        [`${prefix}-late-grant`,`${prefix}-reader`,`${prefix}-new`]);
      }
      return plan;
    };
    const api = new PgTenantMoveApiService(fixture.pool,staleMoves,{now:()=>new Date().toISOString()});
    await assert.rejects(api.preview(actor,`${prefix}-source`,`${prefix}-new`,`${prefix}-key`,`req-${prefix}`),
      (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.tenant_move_preview WHERE source_tenant_id=$1',
      [`${prefix}-source`])).rows[0]?.n,0);
  }
});

test('move execution rejects a preview after an administrator scope version changes', async () => {
  await seed('admin-impact-stale');
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('admin-impact-old','admin-impact-stale-reader','SUBTREE','admin-impact-stale-old',ARRAY['tenant:manage'],false,'ACTIVE',4),('admin-impact-new','admin-impact-stale-reader','SUBTREE','admin-impact-stale-new',ARRAY['tenant:manage'],false,'ACTIVE',5)");
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'admin-impact-stale-source', newParentId: 'admin-impact-stale-new' });
  assert.equal(plan.impact.administratorChanges.length, 2);
  await fixture.pool.query("UPDATE foundation.administrator SET version=version+1 WHERE id='admin-impact-new'");

  await assert.rejects(moves.execute(actor, plan, plan.planHash),
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='admin-impact-stale-source'")).rows[0]!.parent_id, 'admin-impact-stale-old');
});

test('persisted move impact keeps a stable plan hash through JSONB replay and execution', async () => {
  await seed('impact-jsonb');
  for (const tenantId of ['impact-jsonb-old', 'impact-jsonb-new']) {
    await fixture.pool.query("INSERT INTO foundation.config_scope(id,scope_type,tenant_id,version) VALUES($1,'TENANT',$2,1)", [`TENANT:${tenantId}`, tenantId]);
    await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version) VALUES($1,$2,NULL,'GROUP','app','a','ACTIVE',1)", [`${tenantId}-group`, `TENANT:${tenantId}`]);
  }
  await fixture.pool.query("INSERT INTO foundation.config_node(id,scope_id,parent_id,node_type,name,order_key,state,version,namespace,config_key,setting) VALUES ('impact-jsonb-old-value','TENANT:impact-jsonb-old','impact-jsonb-old-group','VALUE','region','a','ACTIVE',2,'app','region','{\"mode\":\"SET\",\"value\":\"old\"}'::jsonb),('impact-jsonb-new-value','TENANT:impact-jsonb-new','impact-jsonb-new-group','VALUE','region','a','ACTIVE',3,'app','region','{\"mode\":\"SET\",\"value\":\"new\"}'::jsonb)");
  await fixture.pool.query("INSERT INTO foundation.identity_subject(id) VALUES ('impact-jsonb-old-actor'),('impact-jsonb-new-actor')");
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES ('impact-jsonb-old-admin','impact-jsonb-old-actor','SUBTREE','impact-jsonb-old',ARRAY['tenant:manage'],false,'ACTIVE',4),('impact-jsonb-new-admin','impact-jsonb-new-actor','SUBTREE','impact-jsonb-new',ARRAY['tenant:manage'],false,'ACTIVE',5)");
  const moves = service(true);
  const api = new PgTenantMoveApiService(fixture.pool, moves, { now: () => new Date().toISOString() });
  const preview = await api.preview(actor, 'impact-jsonb-source', 'impact-jsonb-new', 'impact-jsonb-preview', 'impact-jsonb-preview-request');
  assert.equal(preview.configurationChanges.length, 2);
  assert.equal(preview.administratorChanges.length, 2);
  assert.equal(JSON.stringify(preview).includes('"value":"old"'), false, 'configuration values do not enter the persisted API response');
  assert.equal(JSON.stringify(preview).includes('"value":"new"'), false, 'configuration values do not enter the persisted API response');
  const replay = await api.preview(actor, 'impact-jsonb-source', 'impact-jsonb-new', 'impact-jsonb-preview', 'impact-jsonb-replay-request');
  assert.equal(replay.planHash, preview.planHash);
  const executed = await api.execute(actor, 'impact-jsonb-source', 'impact-jsonb-new', preview.planHash, 1,
    'impact-jsonb-execute', 'impact-jsonb-execute-request');

  assert.equal(executed.status, 200);
  assert.equal(executed.body.parentId, 'impact-jsonb-new');
});

test('move preview API persists a short-lived actor-bound plan and replays the same idempotency key', async () => {
  await seed('api-preview');
  const api = new PgTenantMoveApiService(fixture.pool, service(true), { now: () => new Date().toISOString() });
  const first = await api.preview(actor, 'api-preview-source', 'api-preview-new', 'preview-key-1', 'preview-request-1');
  const replay = await api.preview(actor, 'api-preview-source', 'api-preview-new', 'preview-key-1', 'preview-request-retry');

  assert.equal(first.planHash, replay.planHash);
  assert.equal(replay.requestId, 'preview-request-1');
  assert.deepEqual(Object.keys(first).sort(),['administratorChanges','configurationChanges','expiresAt','grantExpansion','grantLoss','movedTenantCount','planHash','requestId','sourceTenantId','targetParentId','treeVersion']);
  assert.equal(first.sourceTenantId, 'api-preview-source');
  assert.equal(first.targetParentId, 'api-preview-new');
  assert.equal(first.movedTenantCount, 2);
  assert.ok(Date.parse(first.expiresAt) > Date.now());
  assert.ok(Date.parse(first.expiresAt) <= Date.now() + 5 * 60 * 1000 + 1_000);
  assert.deepEqual(first.grantExpansion.map(grant => grant.id), ['api-preview-grant']);
  const rows = await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM foundation.tenant_move_preview
    WHERE source_tenant_id='api-preview-source'`);
  assert.equal(rows.rows[0]?.count, 1);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.security_intent WHERE target_id='api-preview-source' AND operation='SUBTREE_MOVE'")).rowCount,0);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.outbox WHERE aggregate_id='api-preview-source'")).rowCount,0);
  await fixture.pool.query("UPDATE foundation.tenant SET name='source changed',version=version+1 WHERE id='api-preview-source'");
  await assert.rejects(api.preview(actor, 'api-preview-source', 'api-preview-new', 'preview-key-1', 'preview-request-stale'),
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('api-preview-other',NULL,'other','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('api-preview-other','api-preview-other',0)");
  await assert.rejects(api.preview(actor, 'api-preview-source', 'api-preview-other', 'preview-key-1', 'preview-request-changed'),
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
});

test('move API consumes the durable preview once and replays the completed safe tenant DTO', async () => {
  await seed('api-execute');
  const api = new PgTenantMoveApiService(fixture.pool, service(true), { now: () => new Date().toISOString() });
  const preview = await api.preview(actor, 'api-execute-source', 'api-execute-new', 'move-preview-key', 'move-preview-request');
  const plan = await service(true).preview(actor, { sourceId: 'api-execute-source', newParentId: 'api-execute-new' });
  const sourceVersion = (await fixture.pool.query<{version:number}>("SELECT version FROM foundation.tenant WHERE id='api-execute-source'")).rows[0]!.version;
  assert.equal(plan.sourceVersion, sourceVersion);
  assert.match(preview.planHash,/^[a-f0-9]{64}$/);
  const first = await api.execute(actor, 'api-execute-source', 'api-execute-new', preview.planHash, sourceVersion,
    'move-execute-key', 'move-execute-request');
  const replay = await api.execute(actor, 'api-execute-source', 'api-execute-new', preview.planHash, sourceVersion,
    'move-execute-key', 'move-execute-retry');
  const previewReplay = await api.preview(actor, 'api-execute-source', 'api-execute-new', 'move-preview-key', 'move-preview-retry');

  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body).sort(),['description','effectiveActive','id','isolationMode','leaf','localState','name','orderKey','parentId','provisioningState','version']);
  assert.equal(first.body.parentId, 'api-execute-new');
  assert.deepEqual(replay, first);
  assert.equal(previewReplay.planHash, preview.planHash);
  assert.equal(previewReplay.requestId, 'move-preview-request');
  const audits = await fixture.pool.query<{ request_id: string }>(`SELECT request_id FROM foundation.audit
    WHERE aggregate_id='api-execute-source' AND action='tenant.subtree-move'`);
  assert.deepEqual(audits.rows.map(row => row.request_id), ['move-execute-request']);
  const commandCount = await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM foundation.security_intent
    WHERE target_id='api-execute-source' AND operation='SUBTREE_MOVE'`);
  assert.equal(commandCount.rows[0]?.count, 1);
});

test('move API completion is fenced by the current execution owner', async () => {
  await seed('api-owner-fence');
  const moves = service(true);
  let releaseResult!: () => void;
  let signalResultReady!: () => void;
  const resultReady = new Promise<void>(resolve => { signalResultReady = resolve; });
  const resultGate = new Promise<void>(resolve => { releaseResult = resolve; });
  const originalExecute = moves.execute.bind(moves);
  const delayedMoves = Object.create(moves) as TenantMoveService;
  delayedMoves.execute = async (...args: Parameters<TenantMoveService['execute']>) => {
    const result = await originalExecute(...args);
    signalResultReady();
    await resultGate;
    return result;
  };
  const api = new PgTenantMoveApiService(fixture.pool, delayedMoves, { now: () => new Date().toISOString() });
  const preview = await api.preview(actor, 'api-owner-fence-source', 'api-owner-fence-new', 'owner-fence-preview', 'owner-fence-preview-request');
  const sourceVersion = (await fixture.pool.query<{version:number}>(
    "SELECT version FROM foundation.tenant WHERE id='api-owner-fence-source'")).rows[0]!.version;
  const execution = api.execute(actor, 'api-owner-fence-source', 'api-owner-fence-new', preview.planHash, sourceVersion,
    'owner-fence-execute', 'owner-fence-execute-request');
  await resultReady;

  const nextOwner = randomUUID();
  await fixture.pool.query(`UPDATE foundation.tenant_move_preview
    SET execution_owner=$1,lease_until=clock_timestamp()+interval '30 seconds'
    WHERE source_tenant_id='api-owner-fence-source' AND state='STARTING'`, [nextOwner]);
  releaseResult();

  await assert.rejects(execution,
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  const row = (await fixture.pool.query<{state:string;execution_owner:string;execution_result:unknown}>(`SELECT state,execution_owner,execution_result
    FROM foundation.tenant_move_preview WHERE source_tenant_id='api-owner-fence-source'`)).rows[0]!;
  assert.equal(row.state, 'STARTING');
  assert.equal(row.execution_owner, nextOwner);
  assert.equal(row.execution_result, null, 'a stale worker must not persist a completion result');
});

test('move API pending transition is fenced after its execution lease expires', async () => {
  await seed('api-pending-fence');
  const baseMoves = service(true);
  const originalExecute = baseMoves.execute.bind(baseMoves);
  let releaseResult!: () => void;
  let signalResultReady!: () => void;
  const resultReady = new Promise<void>(resolve => { signalResultReady = resolve; });
  const resultGate = new Promise<void>(resolve => { releaseResult = resolve; });
  const moves = Object.create(baseMoves) as TenantMoveService;
  moves.execute = async (...args: Parameters<TenantMoveService['execute']>) => {
    const result = await originalExecute(...args);
    signalResultReady();
    await resultGate;
    return { ...result, status: 'PENDING' } as Awaited<ReturnType<TenantMoveService['execute']>>;
  };
  const api = new PgTenantMoveApiService(fixture.pool, moves, { now: () => new Date().toISOString() });
  const preview = await api.preview(actor, 'api-pending-fence-source', 'api-pending-fence-new', 'pending-fence-preview', 'pending-fence-preview-request');
  const sourceVersion = (await fixture.pool.query<{version:number}>(
    "SELECT version FROM foundation.tenant WHERE id='api-pending-fence-source'")).rows[0]!.version;
  const execution = api.execute(actor, 'api-pending-fence-source', 'api-pending-fence-new', preview.planHash, sourceVersion,
    'pending-fence-execute', 'pending-fence-execute-request');
  await resultReady;

  await fixture.pool.query(`UPDATE foundation.tenant_move_preview
    SET lease_until=clock_timestamp()-interval '1 second'
    WHERE source_tenant_id='api-pending-fence-source' AND state='STARTING'`);
  releaseResult();

  await assert.rejects(execution,
    (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  const row = (await fixture.pool.query<{state:string;execution_owner:string;intent_id:string|null}>(`SELECT state,execution_owner,intent_id
    FROM foundation.tenant_move_preview WHERE source_tenant_id='api-pending-fence-source'`)).rows[0]!;
  assert.equal(row.state, 'STARTING');
  assert.ok(row.execution_owner);
  assert.equal(row.intent_id, null, 'an expired worker must not persist a pending transition');
});

test('preview rejects an archived destination and a root source without side effects', async () => {
  await seed('invalid-state');
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ARCHIVED',version=version+1 WHERE id='invalid-state-new'");
  const moves = service(true);
  await assert.rejects(moves.preview(actor, { sourceId: 'invalid-state-source', newParentId: 'invalid-state-new' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_PARENT_STATE');
  await assert.rejects(moves.preview(actor, { sourceId: 'invalid-state-old', newParentId: 'invalid-state-new' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ARCHIVED',version=version+1 WHERE id='invalid-state-source'");
  await assert.rejects(moves.preview(actor, { sourceId: 'invalid-state-source', newParentId: 'invalid-state-old' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_PARENT_STATE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='invalid-state-source'")).rows[0]!.n, 0);
});

test('preview rejects a missing destination, self-move, and moving a subtree under its descendant', async () => {
  await seed('invalid-targets');
  const moves = service(true);
  await assert.rejects(moves.preview(actor, { sourceId: 'invalid-targets-source', newParentId: 'missing-tenant' }),
    (error: unknown) => error instanceof TenantError && error.code === 'NOT_FOUND');
  await assert.rejects(moves.preview(actor, { sourceId: 'invalid-targets-source', newParentId: 'invalid-targets-source' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  await assert.rejects(moves.preview(actor, { sourceId: 'invalid-targets-source', newParentId: 'invalid-targets-child' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='invalid-targets-source'")).rows[0]!.parent_id, 'invalid-targets-old');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='invalid-targets-source'")).rows[0]!.n, 0);
});

test('preview rejects moving a tenant to its existing parent without registering an intent', async () => {
  await seed('same-parent');
  const moves = service(true);
  const before = await fixture.pool.query<{ version: number }>('SELECT version FROM foundation.tree_version WHERE singleton');

  await assert.rejects(moves.preview(actor, { sourceId: 'same-parent-source', newParentId: 'same-parent-old' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.equal((await fixture.pool.query("SELECT parent_id,version FROM foundation.tenant WHERE id='same-parent-source'")).rows[0]!.version, 1);
  assert.equal((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version, before.rows[0]!.version);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='same-parent-source'")).rows[0]!.n, 0);
});

test('T17 configuration resolution switches inherited source after an atomic tenant move', async () => {
  await seed('config-move');
  const configs = new PgConfigNodeService(fixture.pool, { authorization: { async checkManagement() {}, async checkPlatform() {} }, clock: { now: () => '2026-01-01T00:00:00.000Z' } });
  const oldGroup = await configs.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'config-move-old' }, parentId: null, name: 'old', orderKey: 'a', expectedScopeVersion: 1 });
  const oldValue = await configs.createValue(actor, { scope: oldGroup.scope, parentId: oldGroup.id, name: 'theme', orderKey: 'a', namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'old' }, expectedScopeVersion: 2 });
  const newGroup = await configs.createGroup(actor, { scope: { type: 'TENANT', tenantId: 'config-move-new' }, parentId: null, name: 'new', orderKey: 'a', expectedScopeVersion: 1 });
  const newValue = await configs.createValue(actor, { scope: newGroup.scope, parentId: newGroup.id, name: 'theme', orderKey: 'a', namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'new' }, expectedScopeVersion: 2 });
  const before = await configs.resolveConfig(actor, 'config-move-source', 'ui', 'theme');
  assert.deepEqual(before, { originNodeId: oldValue.id, namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'old' }, sourceTenantId: 'config-move-old', inheritancePath: ['config-move-source', 'config-move-old'], version: oldValue.version });

  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'config-move-source', newParentId: 'config-move-new' });
  await moves.execute(actor, plan, plan.planHash);

  const after = await configs.resolveConfig(actor, 'config-move-source', 'ui', 'theme');
  assert.deepEqual(after, { originNodeId: newValue.id, namespace: 'ui', key: 'theme', setting: { mode: 'SET', value: 'new' }, sourceTenantId: 'config-move-new', inheritancePath: ['config-move-source', 'config-move-new'], version: newValue.version });
  const updated = await createTenantConfigApiHandlers(configs).patch_api_v1_tenants_tenantId_configs_recordId_({
    actor, path: { tenantId: 'config-move-new', recordId: newValue.id }, requestId: 'config-move-parent-update', headers: {}, query: {},
    body: { expectedVersion: newValue.version, type: 'VALUE', mode: 'SET', value: 'new-parent-value' },
  } as never);
  assert.equal(updated.status, 200);
  const expected = { ...after, version: (updated.body as { version: number }).version,
    setting: { mode: 'SET', value: 'new-parent-value' } };
  const coldRead = await configs.resolveConfig(actor, 'config-move-source', 'ui', 'theme');
  assert.deepEqual(coldRead, expected, 'scope version invalidates the prior resolver key after parent config mutation');
  assert.deepEqual(await configs.resolveConfig(actor, 'config-move-source', 'ui', 'theme'), expected,
    'the warmed resolver returns the same source and value');
  assert.deepEqual(await new PgConfigNodeService(fixture.pool, { authorization: { async checkManagement() {}, async checkPlatform() {} }, clock: { now: () => '2026-01-01T00:00:00.000Z' } }).resolveConfig(actor, 'config-move-source', 'ui', 'theme'), expected,
    'a rebuilt resolver returns the same effective value, source, path, and version');
});

test('preview rejects an incomplete descendant closure instead of moving only part of a parent subtree', async () => {
  await seed('broken-closure');
  await fixture.pool.query("DELETE FROM foundation.tenant_closure WHERE ancestor_id='broken-closure-source' AND descendant_id='broken-closure-child'");
  await assert.rejects(service(true).preview(actor, { sourceId: 'broken-closure-source', newParentId: 'broken-closure-new' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='broken-closure-source'")).rows[0]!.parent_id, 'broken-closure-old');
});

test('preview rejects an extra closure edge to a tenant outside the parent-linked subtree', async () => {
  await seed('extra-closure');
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES('extra-closure-outsider','outsider','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('extra-closure-outsider','extra-closure-outsider',0),('extra-closure-source','extra-closure-outsider',2)");

  await assert.rejects(service(true).preview(actor, { sourceId: 'extra-closure-source', newParentId: 'extra-closure-new' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='extra-closure-source'")).rows[0]!.parent_id, 'extra-closure-old');
});

test('preview rejects a cycle in parent pointers even when closure rows are stale', async () => {
  await seed('parent-cycle');
  await fixture.pool.query("UPDATE foundation.tenant SET parent_id='parent-cycle-source' WHERE id='parent-cycle-old'");

  await assert.rejects(service(true).preview(actor, { sourceId: 'parent-cycle-source', newParentId: 'parent-cycle-new' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='parent-cycle-source'")).rows[0]!.parent_id, 'parent-cycle-old');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='parent-cycle-source'")).rows[0]!.n, 0);
});

test('preview rejects a parent-linked subtree deeper than its configured maximum', async () => {
  await seed('deep-subtree');
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('deep-subtree-grandchild','deep-subtree-child','grandchild','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('deep-subtree-grandchild','deep-subtree-grandchild',0),('deep-subtree-source','deep-subtree-grandchild',2),('deep-subtree-child','deep-subtree-grandchild',1),('deep-subtree-old','deep-subtree-grandchild',3)");

  await assert.rejects(service(true, () => true, 1).preview(actor, { sourceId: 'deep-subtree-source', newParentId: 'deep-subtree-new' }),
    (error: unknown) => error instanceof TenantError && error.code === 'MAX_DEPTH');
});

test('audit insertion failure rolls back parent, closure, tree version, outbox and leaves a pending intent', async () => {
  await seed('audit-failure');
  await fixture.pool.query("CREATE FUNCTION foundation.reject_tenant_move_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='tenant.subtree-move' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$");
  await fixture.pool.query('CREATE TRIGGER reject_tenant_move_audit BEFORE INSERT ON foundation.audit FOR EACH ROW EXECUTE FUNCTION foundation.reject_tenant_move_audit()');
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'audit-failure-source', newParentId: 'audit-failure-new' });
  const treeVersion = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version);

  await assert.rejects(moves.execute(actor, plan, plan.planHash), /injected audit failure/);
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='audit-failure-source'")).rows[0]!.parent_id, 'audit-failure-old');
  assert.equal(Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version), treeVersion);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='audit-failure-source'")).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='audit-failure-source'")).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.security_intent WHERE target_id='audit-failure-source'")).rows[0]!.state, 'PENDING');
  await fixture.pool.query('DROP TRIGGER reject_tenant_move_audit ON foundation.audit');
  await fixture.pool.query('DROP FUNCTION foundation.reject_tenant_move_audit()');
});

test('outbox insertion failure rolls back the already staged parent and audit writes', async () => {
  await seed('outbox-failure');
  await fixture.pool.query("CREATE FUNCTION foundation.reject_tenant_move_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='tenant.subtree-moved' THEN RAISE EXCEPTION 'injected outbox failure'; END IF; RETURN NEW; END $$");
  await fixture.pool.query('CREATE TRIGGER reject_tenant_move_outbox BEFORE INSERT ON foundation.outbox FOR EACH ROW EXECUTE FUNCTION foundation.reject_tenant_move_outbox()');
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'outbox-failure-source', newParentId: 'outbox-failure-new' });
  const treeVersion = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version);

  await assert.rejects(moves.execute(actor, plan, plan.planHash), /injected outbox failure/);
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='outbox-failure-source'")).rows[0]!.parent_id, 'outbox-failure-old');
  assert.equal(Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version), treeVersion);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='outbox-failure-source'")).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='outbox-failure-source'")).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.security_intent WHERE target_id='outbox-failure-source'")).rows[0]!.state, 'PENDING');
  await fixture.pool.query('DROP TRIGGER reject_tenant_move_outbox ON foundation.outbox');
  await fixture.pool.query('DROP FUNCTION foundation.reject_tenant_move_outbox()');
});

test('closure insertion row-count mismatch rolls back a partially applied move', async () => {
  await seed('closure-insert-mismatch');
  await fixture.pool.query("CREATE FUNCTION foundation.suppress_one_move_closure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.ancestor_id='closure-insert-mismatch-new' AND NEW.descendant_id='closure-insert-mismatch-source' THEN RETURN NULL; END IF; RETURN NEW; END $$");
  await fixture.pool.query('CREATE TRIGGER suppress_one_move_closure BEFORE INSERT ON foundation.tenant_closure FOR EACH ROW EXECUTE FUNCTION foundation.suppress_one_move_closure()');
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'closure-insert-mismatch-source', newParentId: 'closure-insert-mismatch-new' });
  const treeVersion = Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version);

  await assert.rejects(moves.execute(actor, plan, plan.planHash),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='closure-insert-mismatch-source'")).rows[0]!.parent_id, 'closure-insert-mismatch-old');
  assert.equal(Number((await fixture.pool.query('SELECT version FROM foundation.tree_version WHERE singleton')).rows[0]!.version), treeVersion);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.tenant_closure WHERE ancestor_id='closure-insert-mismatch-new' AND descendant_id IN ('closure-insert-mismatch-source','closure-insert-mismatch-child')")).rows[0]!.n, 0);
  await fixture.pool.query('DROP TRIGGER suppress_one_move_closure ON foundation.tenant_closure');
  await fixture.pool.query('DROP FUNCTION foundation.suppress_one_move_closure()');
});

test('move aborts when an unaffected internal closure edge remains corrupt', async () => {
  await seed('internal-closure-corrupt');
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('internal-closure-corrupt-grandchild','internal-closure-corrupt-child','grandchild','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('internal-closure-corrupt-grandchild','internal-closure-corrupt-grandchild',0),('internal-closure-corrupt-child','internal-closure-corrupt-grandchild',1),('internal-closure-corrupt-source','internal-closure-corrupt-grandchild',2),('internal-closure-corrupt-old','internal-closure-corrupt-grandchild',3)");
  await fixture.pool.query("UPDATE foundation.tenant_closure SET depth=7 WHERE ancestor_id='internal-closure-corrupt-child' AND descendant_id='internal-closure-corrupt-grandchild'");
  const moves = service(true);
  await assert.rejects(moves.preview(actor, { sourceId: 'internal-closure-corrupt-source', newParentId: 'internal-closure-corrupt-new' }),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_TREE');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='internal-closure-corrupt-source'")).rows[0]!.parent_id, 'internal-closure-corrupt-old');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='internal-closure-corrupt-source'")).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query("SELECT depth FROM foundation.tenant_closure WHERE ancestor_id='internal-closure-corrupt-child' AND descendant_id='internal-closure-corrupt-grandchild'")).rows[0]!.depth, 7);
});

test('approved fresh preview moves parent and closure atomically with one audit/outbox', async () => {
  await seed('approved');
  await fixture.pool.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('approved-grandchild','approved-child','grandchild','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('approved-grandchild','approved-grandchild',0),('approved-child','approved-grandchild',1),('approved-source','approved-grandchild',2),('approved-old','approved-grandchild',3)");
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'approved-source', newParentId: 'approved-new' });
  assert.deepEqual(plan.movedTenantIds, ['approved-child', 'approved-grandchild', 'approved-source']);
  const result = await moves.execute(actor, plan, plan.planHash);
  assert.equal(result.status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT parent_id,version FROM foundation.tenant WHERE id='approved-source'")).rows[0]!.parent_id, 'approved-new');
  assert.equal((await fixture.pool.query("SELECT depth FROM foundation.tenant_closure WHERE ancestor_id='approved-new' AND descendant_id='approved-child'")).rows[0]!.depth, 2);
  assert.equal((await fixture.pool.query("SELECT depth FROM foundation.tenant_closure WHERE ancestor_id='approved-new' AND descendant_id='approved-grandchild'")).rows[0]!.depth, 3);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.tenant_closure WHERE ancestor_id='approved-old' AND descendant_id IN ('approved-source','approved-child','approved-grandchild')")).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='approved-source' AND action='tenant.subtree-move'")).rows[0]!.n, 1);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.outbox WHERE aggregate_id='approved-source' AND type='tenant.subtree-moved'")).rows[0]!.n, 1);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [result.intentId])).rows[0]!.state, 'COMPLETE');
});

test('old ancestor grant works before move, pending intent blocks new permits, and move invalidates old scope', async () => {
  const prefix = 'move-old-grant';
  await seed(prefix);
  await fixture.pool.query("UPDATE foundation.access_grant SET state='REVOKED',version=version+1 WHERE id=$1", [`${prefix}-grant`]);
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['read'],true,'2025-01-01T00:00:00Z','2027-01-01T00:00:00Z','ACTIVE',1,$2)", [`${prefix}-old-grant`, `${prefix}-reader`, `${prefix}-old`]);
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)", [`${prefix}-child`, `${prefix}-reader`]);
  const sessions = new PgSessionIdentityAdapter(fixture.pool);
  const token = await sessions.issueSession(`${prefix}-reader`, 60_000);
  const reader = await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(token, `${prefix}-child`);
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let providerExecutions = 0;
  const providerId = `${prefix}-provider`;
  const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1_000, effectAdapters: [{
    providerId,
    async execute() { providerExecutions += 1; throw new Error('provider result is unknown'); },
    async resolve() { return resolution; },
  }] });
  const scope = { targetTenantId: `${prefix}-child`, resource: 'reports', action: 'read' };
  assert.equal(await permits.runAuthorizedOperation(reader, scope, 'READ', async () => 'allowed by old ancestor grant'), 'allowed by old ancestor grant');
  const effect = await permits.runAuthorizedEffect(reader, scope, providerId);
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal(providerExecutions, 1);
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: `${prefix}-source`, newParentId: `${prefix}-new` });
  assert.equal(plan.grantDelta.removed.some(item => item.grantId === `${prefix}-old-grant` && item.movedTarget === `${prefix}-child`), true);
  const pending = await moves.execute(actor, plan, plan.planHash);
  assert.equal(pending.status, 'PENDING');
  await assert.rejects(permits.runAuthorizedOperation(reader, scope, 'READ', async () => 'must be blocked'),
    (error: unknown) => error instanceof TenantError && error.code === 'SECURITY_PENDING');
  assert.equal((await fixture.pool.query('SELECT parent_id FROM foundation.tenant WHERE id=$1', [`${prefix}-source`])).rows[0]!.parent_id, `${prefix}-old`);

  resolution = 'SUCCEEDED';
  assert.equal((await permits.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal((await moves.resume(actor, pending.intentId)).status, 'COMPLETE');
  assert.equal(providerExecutions, 1);
  await assert.rejects(permits.runAuthorizedOperation(reader, scope, 'READ', async () => 'old scope must be denied'), /FORBIDDEN/);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.access_grant WHERE id=$1', [`${prefix}-old-grant`])).rows[0]!.state, 'ACTIVE');
  const audit = (await fixture.pool.query<{ payload: { removedGrantScope: { grantId: string; movedTarget: string }[] } }>(
    "SELECT payload FROM foundation.outbox WHERE aggregate_id=$1 AND type='tenant.subtree-moved'", [`${prefix}-source`])).rows[0]!;
  assert.equal(audit.payload.removedGrantScope.some(item => item.grantId === `${prefix}-old-grant` && item.movedTarget === `${prefix}-child`), true);
});

test('a persisted queued business job reauthorizes its tenant scope after that tenant moves', async () => {
  const prefix = 'move-queued-job';
  await seed(prefix);
  await fixture.pool.query("UPDATE foundation.access_grant SET state='REVOKED',version=version+1 WHERE id=$1", [`${prefix}-grant`]);
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,'reports',ARRAY['read'],true,'2025-01-01T00:00:00Z','2027-01-01T00:00:00Z','ACTIVE',1,$2)", [`${prefix}-old-grant`, `${prefix}-reader`, `${prefix}-old`]);
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)", [`${prefix}-child`, `${prefix}-reader`]);
  await fixture.pool.query(`CREATE TABLE IF NOT EXISTS public.app_queued_business_job (
    id text PRIMARY KEY, tenant_id text NOT NULL, subject_id text NOT NULL,
    resource text NOT NULL, action text NOT NULL, state text NOT NULL
  )`);
  await fixture.pool.query(`INSERT INTO public.app_queued_business_job(id,tenant_id,subject_id,resource,action,state)
    VALUES($1,$2,$3,'reports','read','QUEUED')`, [`${prefix}-job`, `${prefix}-child`, `${prefix}-reader`]);

  const credentialStore = new PgSessionIdentityAdapter(fixture.pool);
  const token = await credentialStore.issueSession(`${prefix}-reader`, 60_000);
  const permits = new PgBusinessPermitService(fixture.pool);
  const jobsBeforeMove = await fixture.pool.query<{ tenant_id: string; subject_id: string; resource: string; action: string; state: string }>(
    'SELECT tenant_id,subject_id,resource,action,state FROM public.app_queued_business_job WHERE id=$1', [`${prefix}-job`]);
  const queuedBeforeMove = jobsBeforeMove.rows[0]!;
  assert.equal(queuedBeforeMove.state, 'QUEUED');
  const firstActor = await new TenantContextFactory(credentialStore, { async assertCanSelect() {} }).create(token, queuedBeforeMove.tenant_id);
  let jobSteps = 0;
  const scope = { targetTenantId: queuedBeforeMove.tenant_id, resource: queuedBeforeMove.resource, action: queuedBeforeMove.action };
  assert.deepEqual(await permits.runAuthorizedSteps({ actor: firstActor, scope, kind: 'READ', maxSteps: 1, async step() {
    jobSteps += 1;
    return { done: false };
  } }), { status: 'LIMIT_REACHED', steps: 1 });
  assert.equal(jobSteps, 1, 'the persisted job is executable while the ancestor grant still covers its tenant');

  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: `${prefix}-source`, newParentId: `${prefix}-new` });
  const moved = await moves.execute(actor, plan, plan.planHash);
  assert.equal(moved.status, 'COMPLETE');
  const queuedAfterMove = (await fixture.pool.query<typeof queuedBeforeMove>(
    'SELECT tenant_id,subject_id,resource,action,state FROM public.app_queued_business_job WHERE id=$1', [`${prefix}-job`])).rows[0]!;
  assert.equal(queuedAfterMove.state, 'QUEUED', 'the app-owned queue persists only job scope, not an authorization snapshot');

  const retryIdentity = new PgSessionIdentityAdapter(fixture.pool);
  const retryActor = await new TenantContextFactory(retryIdentity, { async assertCanSelect() {} }).create(token, queuedAfterMove.tenant_id);
  await assert.rejects(permits.runAuthorizedSteps({ actor: retryActor, scope: {
    targetTenantId: queuedAfterMove.tenant_id, resource: queuedAfterMove.resource, action: queuedAfterMove.action,
  }, kind: 'READ', maxSteps: 1, async step() {
    jobSteps += 1;
    return { done: true, value: 'must not execute after the move' };
  } }), { code: 'FORBIDDEN' });
  assert.equal(jobSteps, 1, 'the retry must recheck current closure and grant state before running a step');
  assert.equal((await fixture.pool.query('SELECT state FROM public.app_queued_business_job WHERE id=$1', [`${prefix}-job`])).rows[0]!.state, 'QUEUED');
  const outbox = (await fixture.pool.query<{ payload: { removedGrantScope: { grantId: string; movedTarget: string }[] } }>(
    "SELECT payload FROM foundation.outbox WHERE aggregate_id=$1 AND type='tenant.subtree-moved'", [`${prefix}-source`])).rows[0]!;
  assert.equal(outbox.payload.removedGrantScope.some(item => item.grantId === `${prefix}-old-grant` && item.movedTarget === `${prefix}-child`), true);
});

test('concurrent moves of one subtree serialize and exactly one plan commits', async () => {
  await seed('concurrent-move');
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES('concurrent-move-alt','alternate','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('concurrent-move-alt','concurrent-move-alt',0)");
  await fixture.pool.query('UPDATE foundation.tree_version SET version=version+1 WHERE singleton');
  const moves = service(true);
  const first = await moves.preview(actor, { sourceId: 'concurrent-move-source', newParentId: 'concurrent-move-new' });
  const second = await moves.preview(actor, { sourceId: 'concurrent-move-source', newParentId: 'concurrent-move-alt' });

  const outcomes = await Promise.allSettled([
    moves.execute(actor, first, first.planHash),
    moves.execute(actor, second, second.planHash),
  ]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled' && item.value.status === 'COMPLETE').length, 1);
  assert.equal(outcomes.filter(item => item.status === 'rejected' && item.reason instanceof TenantError && item.reason.code === 'VERSION_CONFLICT').length, 1);
  const parent = (await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='concurrent-move-source'")).rows[0]!.parent_id;
  assert.ok(['concurrent-move-new', 'concurrent-move-alt'].includes(parent));
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='concurrent-move-source' AND action='tenant.subtree-move'")).rows[0]!.n, 1);
});

test('T07 opposite subtree moves serialize without cycles and retry rejects the now-cyclic plan', async () => {
  const suffix=randomUUID().replaceAll('-','');
  const root=`t07-root-${suffix}`; const a=`t07-a-${suffix}`; const aChild=`t07-a-child-${suffix}`;
  const b=`t07-b-${suffix}`; const bChild=`t07-b-child-${suffix}`;
  const ids=[root,a,aChild,b,bChild];
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,NULL,'root','ACTIVE','READY','SHARED',1),($2,$1,'A','ACTIVE','READY','SHARED',1),
      ($3,$2,'A child','ACTIVE','READY','SHARED',1),($4,$1,'B','ACTIVE','READY','SHARED',1),($5,$4,'B child','ACTIVE','READY','SHARED',1)`,ids);
  await fixture.pool.query(`INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES
    ($1,$1,0),($2,$2,0),($3,$3,0),($4,$4,0),($5,$5,0),
    ($1,$2,1),($1,$3,2),($2,$3,1),($1,$4,1),($1,$5,2),($4,$5,1)`,ids);
  const moves=service(true);
  const aUnderB=await moves.preview(actor,{sourceId:a,newParentId:b});
  const bUnderA=await moves.preview(actor,{sourceId:b,newParentId:a});
  const outcomes=await Promise.allSettled([
    moves.execute(actor,aUnderB,aUnderB.planHash),
    moves.execute(actor,bUnderA,bUnderA.planHash),
  ]);
  const completed=outcomes.map((outcome,index)=>outcome.status==='fulfilled'&&outcome.value.status==='COMPLETE'?index:-1).filter(index=>index>=0);
  assert.equal(completed.length,1,'only one opposite move may commit from the shared tree version');
  assert.equal(outcomes.filter(outcome=>outcome.status==='rejected'&&outcome.reason instanceof TenantError
    && ['VERSION_CONFLICT','INVALID_TREE'].includes(outcome.reason.code)).length,1,
    'the serialized competing move must reject as a stale snapshot or newly detected cycle');
  const cycleSource=completed[0]===0?b:a;
  const cycleTarget=completed[0]===0?a:b;
  await assert.rejects(moves.preview(actor,{sourceId:cycleSource,newParentId:cycleTarget}),
    (error:unknown)=>error instanceof TenantError&&error.code==='INVALID_TREE',
    'fresh retry must reject the opposite move because it would form a cycle');
  await assertClosureMatchesParents(ids);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE action=$1 AND aggregate_id=ANY($2::text[])',
    ['tenant.subtree-move',[a,b]])).rows[0]?.n,1);
});

test('a concurrent tenant create advances the tree snapshot before a waiting move can register', async () => {
  await seed('move-create');
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'move-create-source', newParentId: 'move-create-new' });
  const blocker = await fixture.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(73001,1)');
    const pendingMove = moves.execute(actor, plan, plan.planHash);
    let waiting = false;
    for (let attempt = 0; attempt < 50 && !waiting; attempt += 1) {
      const result = await fixture.pool.query<{ waiting: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE 'SELECT pg_advisory_xact_lock%') AS waiting");
      waiting = result.rows[0]!.waiting;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true, 'move should be queued behind the held tree lock');
    await blocker.query("INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version) VALUES('move-create-created','move-create-new','concurrent child','ACTIVE','READY','SHARED',1)");
    await blocker.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('move-create-created','move-create-created',0),('move-create-new','move-create-created',1)");
    await blocker.query('UPDATE foundation.tree_version SET version=version+1 WHERE singleton');
    await blocker.query('COMMIT');
    await assert.rejects(pendingMove, (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  } catch (error) {
    try { await blocker.query('ROLLBACK'); } catch { /* 已提交时无需回滚 */ }
    throw error;
  } finally {
    blocker.release();
  }
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='move-create-source'")).rows[0]!.parent_id, 'move-create-old');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='move-create-created'")).rows[0]!.parent_id, 'move-create-new');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='move-create-source'")).rows[0]!.n, 0);
  await assertClosureMatchesParents(['move-create-old','move-create-new','move-create-source','move-create-child','move-create-created']);
});

async function assertGrantRaceConflicts(prefix: string, mutateGrant: (tx: TransactionScope) => Promise<void>): Promise<void> {
  await seed(prefix);
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: `${prefix}-source`, newParentId: `${prefix}-new` });
  const uow = new PgUnitOfWork(fixture.pool);
  let acquired!: () => void;
  let release!: () => void;
  const treeLockAcquired = new Promise<void>(resolve => { acquired = resolve; });
  const continueWriter = new Promise<void>(resolve => { release = resolve; });
  const writer = uow.transaction(async tx => {
    await tx.tenants.lockTree();
    acquired();
    await continueWriter;
    await mutateGrant(tx);
  });
  await treeLockAcquired;
  const executing = moves.execute(actor, plan, plan.planHash);
  let waiting = false;
  for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
    const result = await fixture.pool.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted");
    waiting = result.rows[0]!.count > 0;
    if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
  }
  release();
  await writer;
  await assert.rejects(executing, (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query('SELECT parent_id FROM foundation.tenant WHERE id=$1', [`${prefix}-source`])).rows[0]!.parent_id, `${prefix}-old`);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id=$1', [`${prefix}-source`])).rows[0]!.n, 0);
  assert.equal(waiting, true);
}

test('T39 move serializes with grant issuance and rejects the stale grant set', async () => {
  const prefix = 'move-grant-issue-race';
  await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [`${prefix}-issuer`]);
  await assertGrantRaceConflicts(prefix, async tx => tx.businessGrants.insertAccessGrant({
    id: `${prefix}-new-grant`, subjectId: `${prefix}-reader`, targetTenantId: `${prefix}-new`, resource: 'reports', actions: ['read'],
    includeDescendants: true, validFrom: '2025-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', state: 'ACTIVE', version: 1,
  }, `${prefix}-issuer`));
});

test('T39 move serializes with grant revoke and rejects the stale grant version set', async () => {
  const prefix = 'move-grant-revoke-race';
  await assertGrantRaceConflicts(prefix, async tx => { await tx.businessGrants.revokeAccessGrant(`${prefix}-grant`, 2); });
});

test('a grant revoked while a move is pending makes the old move intent conflict without moving the subtree', async () => {
  const prefix = 'pending-grant-revoke';
  await seed(prefix);
  const sessions = new PgSessionIdentityAdapter(fixture.pool);
  const adminId = `${prefix}-admin-subject`;
  await sessions.registerSubject(adminId);
  const adminToken = await sessions.issueSession(adminId, 60_000);
  const adminContext = await new TenantContextFactory(sessions, { async assertCanSelect() {} }).create(adminToken, `${prefix}-new`);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',NULL,ARRAY['*'],true,'ACTIVE',1)", [`${prefix}-admin`, adminId]);
  const effectId = randomUUID();
  await fixture.pool.query("INSERT INTO foundation.security_effect(id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,route_version,ancestor_ids,grant_ids,backend_pid,state) VALUES($1,'move-service-actor','move-service-session',$2,'reports','read','EFFECT',1,1,NULL,ARRAY[$2],ARRAY[]::text[],0,'UNKNOWN')", [effectId, `${prefix}-source`]);
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: `${prefix}-source`, newParentId: `${prefix}-new` });
  const pending = await moves.execute(actor, plan, plan.planHash);
  assert.equal(pending.status, 'PENDING');
  await fixture.pool.query("UPDATE foundation.security_effect SET state='SUCCEEDED' WHERE id=$1", [effectId]);

  const revocation = await new PgAccessGrantAdministrationService(fixture.pool).revokeGrant(adminContext, `${prefix}-grant`);
  assert.equal(revocation.status, 'COMPLETE');
  await assert.rejects(moves.resume(actor, pending.intentId), (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0]!.state, 'CONFLICT');
  assert.equal((await fixture.pool.query('SELECT parent_id FROM foundation.tenant WHERE id=$1', [`${prefix}-source`])).rows[0]!.parent_id, `${prefix}-old`);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action=$2', [`${prefix}-source`, 'tenant.subtree-move'])).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id=$1 AND action=$2', [`grant:${prefix}-grant`, 'business-grant.revoke'])).rows[0]!.n, 1);
});

test('execute rejects a stale tree snapshot before registering a security intent', async () => {
  await seed('stale');
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'stale-source', newParentId: 'stale-new' });
  await fixture.pool.query('UPDATE foundation.tree_version SET version=version+1 WHERE singleton');
  await assert.rejects(moves.execute(actor, plan, plan.planHash), (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='stale-source'")).rows[0]!.parent_id, 'stale-old');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='stale-source'")).rows[0]!.n, 0);
});

test('execute conflicts when an affected grant version changes after preview', async () => {
  await seed('grant-stale');
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'grant-stale-source', newParentId: 'grant-stale-new' });
  await fixture.pool.query("UPDATE foundation.access_grant SET version=version+1 WHERE id='grant-stale-grant'");

  await assert.rejects(moves.execute(actor, plan, plan.planHash), (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='grant-stale-source'")).rows[0]!.parent_id, 'grant-stale-old');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='grant-stale-source'")).rows[0]!.n, 0);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='grant-stale-source'")).rows[0]!.n, 0);
});

test('execute conflicts when a new affected descendant grant appears after preview', async () => {
  await seed('grant-added');
  const moves = service(true);
  const plan = await moves.preview(actor, { sourceId: 'grant-added-source', newParentId: 'grant-added-new' });
  await fixture.pool.query("INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES('grant-added-late','grant-added-reader','grant-added-new','billing',ARRAY['read'],true,'2025-01-01T00:00:00Z','2027-01-01T00:00:00Z','ACTIVE',1,'grant-added-reader')");

  await assert.rejects(moves.execute(actor, plan, plan.planHash), (error: unknown) => error instanceof TenantError && error.code === 'VERSION_CONFLICT');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='grant-added-source'")).rows[0]!.parent_id, 'grant-added-old');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.security_intent WHERE target_id='grant-added-source'")).rows[0]!.n, 0);
});

test('UNKNOWN effect leaves the move pending; a new service resumes once after reconciliation', async () => {
  await seed('pending');
  const effectId = randomUUID();
  await fixture.pool.query("INSERT INTO foundation.security_effect(id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,route_version,ancestor_ids,grant_ids,backend_pid,state) VALUES($1,'move-service-actor','move-service-session','pending-source','reports','read','EFFECT',1,1,NULL,ARRAY['pending-source'],ARRAY[]::text[],0,'UNKNOWN')", [effectId]);
  const initialService = service(true);
  const plan = await initialService.preview(actor, { sourceId: 'pending-source', newParentId: 'pending-new' });
  const pending = await initialService.execute(actor, plan, plan.planHash);
  assert.equal(pending.status, 'PENDING');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='pending-source'")).rows[0]!.parent_id, 'pending-old');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0]!.state, 'PENDING');

  await fixture.pool.query("UPDATE foundation.security_effect SET state='SUCCEEDED' WHERE id=$1", [effectId]);
  const resumed = await service(true).resume(actor, pending.intentId);
  assert.equal(resumed.status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT parent_id,version FROM foundation.tenant WHERE id='pending-source'")).rows[0]!.parent_id, 'pending-new');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='pending-source' AND action='tenant.subtree-move'")).rows[0]!.n, 1);
  await fixture.pool.query("UPDATE foundation.tenant SET name='renamed after move',version=version+1 WHERE id='pending-source'");
  const duplicate = await service(true).resume(actor, pending.intentId);
  assert.equal(duplicate.status, 'COMPLETE');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='pending-source' AND action='tenant.subtree-move'")).rows[0]!.n, 1);
});

test('resume blocks a pending move when source-side management authority is revoked', async () => {
  await seed('auth-revoked');
  let canManage = true;
  const effectId = randomUUID();
  await fixture.pool.query("INSERT INTO foundation.security_effect(id,actor_subject_id,actor_session_ref,target_tenant_id,resource,action,kind,identity_version,tree_version,route_version,ancestor_ids,grant_ids,backend_pid,state) VALUES($1,'move-service-actor','move-service-session','auth-revoked-source','reports','read','EFFECT',1,1,NULL,ARRAY['auth-revoked-source'],ARRAY[]::text[],0,'UNKNOWN')", [effectId]);
  const moves = service(true, () => canManage);
  const plan = await moves.preview(actor, { sourceId: 'auth-revoked-source', newParentId: 'auth-revoked-new' });
  const pending = await moves.execute(actor, plan, plan.planHash);
  assert.equal(pending.status, 'PENDING');
  await fixture.pool.query("UPDATE foundation.security_effect SET state='SUCCEEDED' WHERE id=$1", [effectId]);
  canManage = false;

  await assert.rejects(moves.resume(actor, pending.intentId), (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
  assert.equal((await fixture.pool.query("SELECT parent_id FROM foundation.tenant WHERE id='auth-revoked-source'")).rows[0]!.parent_id, 'auth-revoked-old');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [pending.intentId])).rows[0]!.state, 'BLOCKED_AUTH');
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM foundation.audit WHERE aggregate_id='auth-revoked-source'")).rows[0]!.n, 0);
});
