import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgBusinessPermitService, PgScopedDataService, PgSessionIdentityAdapter, createTenantIsolationMigrationApiHandlers } from '@ts-foundation/tenant-postgres';
import { PgTenantLifecycleService } from '@ts-foundation/tenant-postgres';
import type { PgIsolationMigrationService } from '@ts-foundation/tenant-postgres';
import type { IsolationMigration, IsolationMigrationInput, IsolationMigrationProvider, IsolationMigrationRouteSnapshot, IsolationMigrationRunResult, TenantContext, TenantPurgeProviders } from '@ts-foundation/tenant-core';
import { Pool, type PoolClient } from 'pg';
import { createPgFixture } from './fixture.js';
import { resolveRoute } from '../../packages/tenant-postgres/src/route-resolver.js';
import { PgRoutePoolManager } from '../../packages/tenant-postgres/src/pool-manager.js';
import { PgIsolationMigrationRepository } from '../../packages/tenant-postgres/src/isolation-migration-repository.js';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { PgTenantJobQueryService } from '../../packages/tenant-postgres/src/job-query-service.js';
import { advanceIsolationMigration, createIsolationMigration } from '../../packages/tenant-core/src/policies/isolation-migration.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('workflow job request IDs come from the immutable workflow row, not timestamp proximity', () => {
  const source = readFileSync('packages/tenant-postgres/src/job-query-service.ts', 'utf8');
  assert.match(source, /SELECT w\.id,w\.tenant_id,w\.type,w\.state,w\.step,w\.attempt,w\.version,w\.request_id/);
  assert.doesNotMatch(source, /abs\(extract\(epoch FROM \(a\.occurred_at-p\.created_at\)\)\)/);
});

async function createLegacyIsolationMigrationFixture() {
  const legacy = await createPgFixture('032-isolation-migration-rollback.sql');
  await legacy.pool.query(`DROP INDEX foundation.isolation_migration_one_active_per_tenant;
    DROP INDEX foundation.isolation_migration_recovery;
    DROP INDEX IF EXISTS foundation.isolation_migration_one_active_per_tenant_v2;
    CREATE UNIQUE INDEX isolation_migration_one_active_per_tenant
      ON foundation.isolation_migration(tenant_id) WHERE state NOT IN ('COMPLETE','ROLLED_BACK','FAILED');
    CREATE INDEX isolation_migration_recovery ON foundation.isolation_migration(state,lease_until,created_at)
      WHERE state NOT IN ('COMPLETE','ROLLED_BACK','FAILED');
    DO $body$ DECLARE item record; BEGIN
      FOR item IN SELECT conname FROM pg_constraint
        WHERE conrelid='foundation.isolation_migration'::regclass AND contype='c'
          AND pg_get_constraintdef(oid) LIKE '%resume_state%'
          AND pg_get_constraintdef(oid) ~ '(^|[^a-z_])state([^a-z_]|$)'
      LOOP EXECUTE format('ALTER TABLE foundation.isolation_migration DROP CONSTRAINT %I',item.conname); END LOOP;
    END $body$;
    ALTER TABLE foundation.isolation_migration ADD CONSTRAINT legacy_isolation_migration_state_resume_check
      CHECK ((state IN ('BLOCKED_AUTH','UNKNOWN')) = (resume_state IS NOT NULL));`);
  return legacy;
}

async function applyRollbackMigration(pool: Pool, afterActiveIndexBuild?: () => Promise<void>): Promise<void> {
  await pool.query(readFileSync('packages/tenant-postgres/migrations/031z-isolation-migration-active-tenant-index-build.sql','utf8'));
  await afterActiveIndexBuild?.();
  await pool.query(readFileSync('packages/tenant-postgres/migrations/032-isolation-migration-rollback.sql', 'utf8'));
  for (const file of [
    '032z-isolation-migration-active-index-drop.sql',
    '032z-isolation-migration-active-index-rename.sql',
    '032z-isolation-migration-recovery-index-build.sql',
    '032z-isolation-migration-recovery-index-drop.sql',
    '032z-isolation-migration-recovery-index-rename.sql',
  ]) await pool.query(readFileSync(`packages/tenant-postgres/migrations/${file}`,'utf8'));
}

async function insertIsolationMigration(pool: Pool, id: string, tenantId: string, state: string, resumeState: string | null): Promise<void> {
  await pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'migration','ACTIVE','READY','SHARED',1) ON CONFLICT(id) DO NOTHING", [tenantId]);
  await pool.query(`INSERT INTO foundation.isolation_migration
      (id,tenant_id,idempotency_key,payload_hash,authorized_subject_id,state,resume_state,route_snapshots,dataset_ids)
    VALUES($1,$2,$3,$4,'migration-admin',$5,$6,'[{\"bindingId\":\"b\"}]'::jsonb,'[\"orders\"]'::jsonb)`,
  [id,tenantId,`migration-${id}`,'a'.repeat(64),state,resumeState]);
}

interface MigrationService {
  start(actor: TenantContext, input: IsolationMigrationInput, idempotencyKey: string, requestId?: string): Promise<{ id: string; requestId: string }>;
  startForTenant(actor: TenantContext, input: {tenantId:string;isolationMode:'SHARED'|'DEDICATED';expectedVersion:number;sourceId?:string},
    idempotencyKey:string,requestId:string): Promise<{id:string;requestId:string}>;
  claim(actor: TenantContext, migrationId: string, owner: string): Promise<
    { status: 'CLAIMED'; lease: { id: string; owner: string; attempt: number } } |
    { status: 'BUSY' | 'COMPLETE' | 'CONFLICT' }>;
  runNext(actor: TenantContext, migrationId: string, lease: { id: string; owner: string; attempt: number }): Promise<IsolationMigrationRunResult>;
  requestRollback(actor: TenantContext, migrationId: string, owner: string): Promise<
    { status: 'CLAIMED'; lease: { id: string; owner: string; attempt: number } } | { status: 'BUSY' | 'CONFLICT' }>;
  resumeAuthorization(actor: TenantContext, migrationId: string, lease: { id: string; owner: string; attempt: number }): Promise<void>;
  retryFailed(actor: TenantContext, migrationId: string, lease: { id: string; owner: string; attempt: number }): Promise<void>;
}

interface MigrationServiceOptions {
  provider: IsolationMigrationProvider;
  datasetCatalog: { listDatasetIds(routeSnapshots: readonly unknown[]): readonly string[] };
  targetSourceResolver?: { resolveTargetSourceIds(input: {tenantId:string;isolationMode:'SHARED'|'DEDICATED';
    routes:readonly Omit<IsolationMigrationRouteSnapshot,'targetSourceId'>[];requestedSourceId?:string}): Promise<Readonly<Record<string,string>>> };
  clock: { now(): string }; leaseMs: number;
}

async function migrationService(pool: Pool, options: MigrationServiceOptions): Promise<MigrationService> {
  const api = await import('@ts-foundation/tenant-postgres') as unknown as {
    PgIsolationMigrationService?: new (pool: Pool, options: MigrationServiceOptions) => MigrationService;
  };
  assert.equal(typeof api.PgIsolationMigrationService, 'function', 'fixed PG isolation migration service is absent');
  return new api.PgIsolationMigrationService!(pool, options);
}

test('M11 database guard rejects impossible states and cursor changes on failure transitions', async () => {
  const setup = await setupMigration();
  await setup.service.start(setup.actor,setup.input,`guard-${setup.suffix}`);
  await assert.rejects(fixture.pool.query(`UPDATE foundation.isolation_migration SET state='COMPLETE',version=version+1 WHERE id=$1`,
    [setup.migrationId]), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query(`UPDATE foundation.isolation_migration SET state='FAILED',resume_state='REQUESTED',cursor=1,version=version+1 WHERE id=$1`,
    [setup.migrationId]), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  assert.deepEqual((await fixture.pool.query('SELECT state,resume_state,cursor FROM foundation.isolation_migration WHERE id=$1',
    [setup.migrationId])).rows, [{ state: 'REQUESTED', resume_state: null, cursor: 0 }]);
});

async function setupMigration(datasetIds: readonly string[] = ['orders'], copyOutcomes: Readonly<Record<string,'CONFIRMED'|'UNKNOWN'|'FAILED_NO_EFFECT'>> = {},
  verifyOutcomes: Readonly<Record<string,'VERIFIED'|'UNKNOWN'|'MISMATCH'>> = {}, providerOverride?: IsolationMigrationProvider,
  targetVerifyOutcome: 'VERIFIED'|'UNKNOWN'|'MISMATCH' = 'VERIFIED',
  rollbackCopyOutcome: 'CONFIRMED'|'UNKNOWN'|'FAILED_NO_EFFECT' = 'CONFIRMED',
  rollbackVerifyOutcome: 'VERIFIED'|'UNKNOWN'|'MISMATCH' = 'VERIFIED',
  targetSourceResolver?: MigrationServiceOptions['targetSourceResolver']) {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `isolation-tenant-${suffix}`;
  const subjectId = `isolation-subject-${suffix}`;
  const migrationId = `isolation-migration-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(subjectId);
  const credential = await identity.issueSession(subjectId, 60_000);
  const actor = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, tenantId);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'migration','ACTIVE','READY','SHARED',1)", [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query("INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code,service_name) VALUES('MODULE','orders','orders','orders','ACTIVE',1,'orders','orders') ON CONFLICT(category,id) DO NOTHING");
  await fixture.pool.query(
    `INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
      VALUES('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true),('DATASOURCE',$2,'SOURCE',$2,$2,'ACTIVE',1,'postgres',true)`,
    [`source-old-${suffix}`,`source-new-${suffix}`],
  );
  await fixture.pool.query(
    "INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version) VALUES($1,$2,'orders','primary',$3,'TENANT_FIRST',true,'ACTIVE',1)",
    [`binding-${suffix}`,tenantId,`source-old-${suffix}`],
  );
  await fixture.pool.query(
    "INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version) VALUES($1,$2,1,$3,'EXACT',1)",
    [`route-${suffix}`,`binding-${suffix}`,`source-old-${suffix}`],
  );
  await fixture.pool.query(
    "INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',ARRAY['tenant:isolation-migrate','tenant:read','tenant:deactivate'],false,'ACTIVE',1)",
    [`migration-admin-${suffix}`,subjectId],
  );
  await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [tenantId,subjectId]);
  await fixture.pool.query(
    `INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,
      valid_from,expires_at,state,version,issued_by)
     VALUES($1,$2,$3,'orders',ARRAY['read','write','effect'],false,clock_timestamp()-interval '1 minute',
       clock_timestamp()+interval '1 hour','ACTIVE',1,$2)`,
    [`migration-grant-${suffix}`,subjectId,tenantId],
  );
  const providerCopyCalls = new Map<string,number>();
  let providerLookupCalls = 0;
  let afterCopyConfirmed: () => Promise<void> = async () => {};
  const providerHasCopy = new Set<string>();
  const providerHasRollbackCopy = new Set<string>();
  const defaultProvider: IsolationMigrationProvider = {
    async lookupCopy(_actor, _migration, datasetId) {
      providerLookupCalls++;
      return providerHasCopy.has(datasetId) ? { status: 'CONFIRMED', receiptReference: `pg-copy-receipt-${datasetId}` } : { status: 'NOT_FOUND' };
    },
    async copyDataset(_actor, _migration, datasetId) {
      providerCopyCalls.set(datasetId,(providerCopyCalls.get(datasetId) ?? 0)+1);
      const status = copyOutcomes[datasetId] ?? 'CONFIRMED';
      if (status === 'CONFIRMED') {
        providerHasCopy.add(datasetId);
        await afterCopyConfirmed();
        return { status, receiptReference: `pg-copy-receipt-${datasetId}` };
      }
      return { status };
    },
    async lookupRollbackCopy(_actor, _migration, datasetId) { return providerHasRollbackCopy.has(datasetId)
      ? { status: 'CONFIRMED', receiptReference: `pg-rollback-receipt-${datasetId}` } : { status: 'NOT_FOUND' }; },
    async copyDatasetBack(_actor, _migration, datasetId) {
      providerCopyCalls.set(`rollback:${datasetId}`,(providerCopyCalls.get(`rollback:${datasetId}`) ?? 0)+1);
      if (rollbackCopyOutcome !== 'CONFIRMED') return { status: rollbackCopyOutcome };
      providerHasRollbackCopy.add(datasetId);
      return { status: 'CONFIRMED', receiptReference: `pg-rollback-receipt-${datasetId}` };
    },
    async verifyDataset(_actor, _migration, datasetId) {
      if (verifyOutcomes[datasetId] && verifyOutcomes[datasetId] !== 'VERIFIED') return { status: verifyOutcomes[datasetId] };
      return { status: 'VERIFIED', sourceCount: 1, targetCount: 1,
        sourceChecksum: 'c'.repeat(64), targetChecksum: 'c'.repeat(64) };
    },
    async verifyDatasetBack() { return rollbackVerifyOutcome === 'VERIFIED'
      ? { status: 'VERIFIED', sourceCount: 1, targetCount: 1, sourceChecksum: 'b'.repeat(64), targetChecksum: 'b'.repeat(64) }
      : { status: rollbackVerifyOutcome }; },
    async verifyTarget() { return targetVerifyOutcome === 'VERIFIED'
      ? { status: 'VERIFIED', sourceCount: 1, targetCount: 1, sourceChecksum: 'f'.repeat(64), targetChecksum: 'f'.repeat(64) }
      : { status: targetVerifyOutcome }; },
  };
  const provider = providerOverride ?? defaultProvider;
  let clockTick = Date.now() + 60_000;
  const now = new Date(clockTick++).toISOString();
  const serviceOptions: MigrationServiceOptions = {
    provider, datasetCatalog: { listDatasetIds: () => datasetIds }, ...(targetSourceResolver ? {targetSourceResolver} : {}),
    clock: { now: () => new Date(clockTick++).toISOString() }, leaseMs: 30_000,
  };
  const service = await migrationService(fixture.pool,serviceOptions);
  const input = {
    id: migrationId,
    tenantId,
    routeSnapshots: [{ bindingId: `binding-${suffix}`, routeId: `route-${suffix}`, tenantId, moduleId: 'orders',
      alias: 'primary', sourceId: `source-old-${suffix}`, targetSourceId: `source-new-${suffix}`, bindingVersion: 1, version: 1 }],
    datasetIds: [...datasetIds],
    createdAt: now,
  };
  return { actor, tenantId, migrationId, input, service, suffix,
    restartService: () => migrationService(fixture.pool,serviceOptions),
    providerCalls: () => ({ copy: [...providerCopyCalls.values()].reduce((a,b) => a+b,0), lookup: providerLookupCalls }),
    providerCopyCount: (datasetId: string) => providerCopyCalls.get(datasetId) ?? 0,
    rollbackCopyCount: (datasetId: string) => providerCopyCalls.get(`rollback:${datasetId}`) ?? 0,
    afterCopyConfirmed: (callback: () => Promise<void>) => { afterCopyConfirmed = callback; } };
}

async function runEveryCheckpointAcrossWorkerRestart(
  setup: Awaited<ReturnType<typeof setupMigration>>,
  migrationId: string,
  expectedSteps: readonly string[],
  serviceFactory: () => Promise<MigrationService> = setup.restartService,
): Promise<void> {
  let service = await serviceFactory();
  let claim = await service.claim(setup.actor,migrationId,`restart-0-${setup.suffix}`);
  assert.equal(claim.status,'CLAIMED');
  if (claim.status !== 'CLAIMED') assert.fail('expected first worker lease');
  let lease = claim.lease;

  for (const [index,step] of expectedSteps.entries()) {
    assert.deepEqual(await service.runNext(setup.actor,migrationId,lease),
      { status:'STEP_COMPLETED',step });
    if (index === expectedSteps.length - 1) {
      service = await serviceFactory();
      assert.deepEqual(await service.claim(setup.actor,migrationId,`restart-${index+1}-${setup.suffix}`),
        { status:'COMPLETE' },'the final committed checkpoint must survive a worker restart');
      continue;
    }
    await fixture.pool.query("UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [migrationId]);
    service = await serviceFactory();
    claim = await service.claim(setup.actor,migrationId,`restart-${index+1}-${setup.suffix}`);
    assert.equal(claim.status,'CLAIMED',`worker takeover failed after ${step}`);
    if (claim.status !== 'CLAIMED') assert.fail(`expected a successor lease after ${step}`);
    lease = claim.lease;
  }
}

async function advanceToAllFrozen(setup: Awaited<ReturnType<typeof setupMigration>>, input: IsolationMigrationInput = setup.input) {
  await setup.service.start(setup.actor,input,`advance-${setup.suffix}`);
  const claim = await setup.service.claim(setup.actor,setup.migrationId,`worker-${setup.suffix}`);
  assert.equal(claim.status,'CLAIMED');
  if (claim.status !== 'CLAIMED') throw new Error('migration lease unavailable');
  const lease = claim.lease;
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease), { status: 'STEP_COMPLETED', step: 'FREEZE_WRITES' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease), { status: 'STEP_COMPLETED', step: 'START_COPY' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease), { status: 'STEP_COMPLETED', step: 'COPY_DATASET' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease), { status: 'STEP_COMPLETED', step: 'VERIFY_DATASET' });
  return lease;
}

async function addSecondRoute(setup: Awaited<ReturnType<typeof setupMigration>>) {
  const second = {
    bindingId: `binding-analytics-${setup.suffix}`,
    routeId: `route-analytics-${setup.suffix}`,
    tenantId: setup.tenantId,
    moduleId: 'orders',
    alias: 'analytics',
    sourceId: `source-old-analytics-${setup.suffix}`,
    targetSourceId: `source-new-analytics-${setup.suffix}`,
    bindingVersion: 1,
    version: 1,
  };
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
    VALUES('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true),('DATASOURCE',$2,'SOURCE',$2,$2,'ACTIVE',1,'postgres',true)`,
  [second.sourceId,second.targetSourceId]);
  await fixture.pool.query(`INSERT INTO foundation.datasource_binding
    (id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
    VALUES($1,$2,'orders','analytics',$3,'TENANT_FIRST',false,'ACTIVE',1)`, [second.bindingId,setup.tenantId,second.sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version)
    VALUES($1,$2,1,$3,'EXACT',1)`, [second.routeId,second.bindingId,second.sourceId]);
  setup.input = { ...setup.input, routeSnapshots: [...setup.input.routeSnapshots,second] };
}

function createPgCopyProvider(source: Pool, target: Pool): IsolationMigrationProvider {
  const receipts = new Map<string,string>();
  const verifyTenantRows = async (tenantId: string) => {
    const sourceRows = (await source.query<{ id: string; payload: string }>(
      'SELECT id,payload FROM public.m11_rows WHERE tenant_id=$1 ORDER BY id',[tenantId])).rows;
    const targetRows = (await target.query<{ id: string; payload: string }>(
      'SELECT id,payload FROM public.m11_rows WHERE tenant_id=$1 ORDER BY id',[tenantId])).rows;
    const checksum = (rows: readonly { id: string; payload: string }[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    return { status: 'VERIFIED' as const, sourceCount: sourceRows.length, targetCount: targetRows.length,
      sourceChecksum: checksum(sourceRows), targetChecksum: checksum(targetRows) };
  };
  return {
    async lookupCopy(_actor,_migration,_datasetId,operationKey) {
      const receipt = receipts.get(operationKey);
      return receipt ? { status: 'CONFIRMED', receiptReference: receipt } : { status: 'NOT_FOUND' };
    },
    async copyDataset(_actor,migration,_datasetId,operationKey) {
      const receipt = receipts.get(operationKey);
      if (receipt) return { status: 'CONFIRMED', receiptReference: receipt };
      const rows = (await source.query<{ id: string; payload: string }>(
        'SELECT id,payload FROM public.m11_rows WHERE tenant_id=$1 ORDER BY id',[migration.tenantId])).rows;
      for (const row of rows) await target.query(`INSERT INTO public.m11_rows(tenant_id,id,payload) VALUES($1,$2,$3)
        ON CONFLICT(tenant_id,id) DO UPDATE SET payload=EXCLUDED.payload`,[migration.tenantId,row.id,row.payload]);
      const nextReceipt = `pg-copy-${operationKey}`;
      receipts.set(operationKey,nextReceipt);
      return { status: 'CONFIRMED', receiptReference: nextReceipt };
    },
    async lookupRollbackCopy(_actor,_migration,_datasetId,operationKey) {
      const receipt = receipts.get(operationKey);
      return receipt ? { status: 'CONFIRMED', receiptReference: receipt } : { status: 'NOT_FOUND' };
    },
    async copyDatasetBack(_actor,migration,_datasetId,operationKey) {
      const receipt = receipts.get(operationKey);
      if (receipt) return { status: 'CONFIRMED', receiptReference: receipt };
      const rows = (await target.query<{ id: string; payload: string }>(
        'SELECT id,payload FROM public.m11_rows WHERE tenant_id=$1 ORDER BY id',[migration.tenantId])).rows;
      for (const row of rows) await source.query(`INSERT INTO public.m11_rows(tenant_id,id,payload) VALUES($1,$2,$3)
        ON CONFLICT(tenant_id,id) DO UPDATE SET payload=EXCLUDED.payload`,[migration.tenantId,row.id,row.payload]);
      const nextReceipt = `pg-copy-${operationKey}`;
      receipts.set(operationKey,nextReceipt);
      return { status: 'CONFIRMED', receiptReference: nextReceipt };
    },
    async verifyDataset(_actor,migration) { return verifyTenantRows(migration.tenantId); },
    async verifyDatasetBack(_actor,migration) { return verifyTenantRows(migration.tenantId); },
    async verifyTarget(_actor,migration) { return verifyTenantRows(migration.tenantId); },
  };
}

test('M11 persists immutable migration snapshots with a fenced lease tuple', async () => {
  const table = await fixture.pool.query<{ relation: string | null }>(
    "SELECT to_regclass('foundation.isolation_migration') AS relation",
  );
  assert.equal(table.rows[0]?.relation, 'foundation.isolation_migration');

  const columns = await fixture.pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema='foundation' AND table_name='isolation_migration'`,
  );
  const names = new Set(columns.rows.map(row => row.column_name));
  for (const required of ['id', 'tenant_id', 'state', 'cursor', 'version', 'route_snapshots',
    'dataset_ids', 'idempotency_key', 'payload_hash', 'authorized_subject_id', 'owner', 'attempt', 'lease_until',
    'source_isolation_mode', 'target_isolation_mode', 'expected_tenant_version']) {
    assert.ok(names.has(required), `missing durable migration field: ${required}`);
  }
});

test('M11 freezes source mode and restores it atomically with routes during rollback', async () => {
  const setup = await setupMigration();
  Object.assign(setup.input,{ targetIsolationMode: 'DEDICATED',expectedTenantVersion: 1 });
  const lease = await advanceToAllFrozen(setup);
  const intent = await fixture.pool.query<{source_isolation_mode:string;target_isolation_mode:string;expected_tenant_version:number}>(
    `SELECT source_isolation_mode,target_isolation_mode,expected_tenant_version::int AS expected_tenant_version
      FROM foundation.isolation_migration WHERE id=$1`,[setup.migrationId]);
  assert.deepEqual(intent.rows,[{ source_isolation_mode:'SHARED',target_isolation_mode:'DEDICATED',expected_tenant_version:1 }]);

  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),{ status:'STEP_COMPLETED',step:'SWITCH_ROUTES' });
  assert.deepEqual((await fixture.pool.query<{isolation_mode:string;version:number}>(
    'SELECT isolation_mode,version FROM foundation.tenant WHERE id=$1',[setup.tenantId])).rows,
    [{ isolation_mode:'DEDICATED',version:2 }]);
  for (const step of ['START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'] as const) {
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),{ status:'STEP_COMPLETED',step });
  }

  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
    [setup.migrationId]);
  const rollback = await setup.service.requestRollback(setup.actor,setup.migrationId,`rollback-worker-${setup.suffix}`);
  assert.equal(rollback.status,'CLAIMED');
  if (rollback.status !== 'CLAIMED') assert.fail('expected rollback lease');
  for (const step of ['ROLLBACK_COPY_DATASET','ROLLBACK_VERIFY_DATASET','RESTORE_ROUTES'] as const) {
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),{ status:'STEP_COMPLETED',step });
  }
  assert.deepEqual((await fixture.pool.query<{isolation_mode:string;version:number}>(
    'SELECT isolation_mode,version FROM foundation.tenant WHERE id=$1',[setup.tenantId])).rows,
    [{ isolation_mode:'SHARED',version:3 }]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.data_route WHERE id=$1 AND source_id=$2',
    [setup.input.routeSnapshots[0]!.routeId,setup.input.routeSnapshots[0]!.sourceId])).rowCount,1);
});

test('032 upgrades the legacy FAILED cross-field check to preserve its resume phase', async () => {
  const legacy = await createLegacyIsolationMigrationFixture();
  try {
    await applyRollbackMigration(legacy.pool);
    await insertIsolationMigration(legacy.pool,'upgrade-failed-active','upgrade-active-tenant','FAILED','COPYING');
    await insertIsolationMigration(legacy.pool,'upgrade-failed-resume','upgrade-failed-tenant','FAILED','COPYING');
    assert.deepEqual((await legacy.pool.query('SELECT state,resume_state FROM foundation.isolation_migration WHERE id=$1',
      ['upgrade-failed-resume'])).rows,[{ state:'FAILED',resume_state:'COPYING' }]);
  } finally {
    await legacy.close();
  }
});

test('032 upgrades legacy active and recovery indexes so FAILED remains claimable and blocks duplicates', async () => {
  const legacy = await createLegacyIsolationMigrationFixture();
  try {
    await insertIsolationMigration(legacy.pool,'upgrade-preexisting-active','upgrade-preexisting-tenant','REQUESTED',null);
    const transactionalMigration = readFileSync('packages/tenant-postgres/migrations/032-isolation-migration-rollback.sql','utf8');
    assert.doesNotMatch(transactionalMigration,/DROP INDEX IF EXISTS foundation\.isolation_migration_recovery/,
      'the transactional rollback migration must not drop the populated recovery index');
    assert.doesNotMatch(transactionalMigration,/CREATE INDEX isolation_migration_recovery\s/,
      'the transactional rollback migration must not rebuild the recovery index with blocking DDL');
    assert.doesNotMatch(transactionalMigration,/CREATE UNIQUE INDEX isolation_migration_one_active_per_tenant\s/,
      'the transactional rollback migration must not rebuild the populated active-per-tenant index with blocking DDL');
    assert.doesNotMatch(transactionalMigration,/DROP INDEX IF EXISTS foundation\.isolation_migration_one_active_per_tenant/,
      'the transactional rollback migration must not remove the old index before the online handoff');
    const activeIndexBuild = readFileSync('packages/tenant-postgres/migrations/031z-isolation-migration-active-tenant-index-build.sql','utf8');
    assert.match(activeIndexBuild,/CREATE UNIQUE INDEX CONCURRENTLY isolation_migration_one_active_per_tenant_v2/);
    assert.doesNotMatch(activeIndexBuild,/^\s*(BEGIN|COMMIT)\s*;/m,'the online unique-index build must be a standalone statement');
    const activeIndexDrop = readFileSync('packages/tenant-postgres/migrations/032z-isolation-migration-active-index-drop.sql','utf8');
    assert.match(activeIndexDrop,/DROP INDEX CONCURRENTLY IF EXISTS foundation\.isolation_migration_one_active_per_tenant/);
    assert.doesNotMatch(activeIndexDrop,/^\s*(BEGIN|COMMIT)\s*;/m,'the online index drop must be a standalone statement');
    const onlineBuild = readFileSync('packages/tenant-postgres/migrations/032z-isolation-migration-recovery-index-build.sql','utf8');
    assert.match(onlineBuild,/CREATE INDEX CONCURRENTLY isolation_migration_recovery_v2/);
    assert.doesNotMatch(onlineBuild,/^\s*(BEGIN|COMMIT)\s*;/m,'the online index build must be a standalone migration statement');
    await applyRollbackMigration(legacy.pool, async () => {
      const overlap = await legacy.pool.query<{ index_name:string; valid:boolean }>(`SELECT index_class.relname AS index_name,index_info.indisvalid AS valid
        FROM pg_index index_info JOIN pg_class index_class ON index_class.oid=index_info.indexrelid
        WHERE index_info.indrelid='foundation.isolation_migration'::regclass
          AND index_class.relname IN ('isolation_migration_one_active_per_tenant','isolation_migration_one_active_per_tenant_v2')`);
      assert.equal(overlap.rowCount,2,'legacy and replacement unique indexes must coexist during the online build');
      assert.ok(overlap.rows.every(item=>item.valid));
    });
    await insertIsolationMigration(legacy.pool,'upgrade-failed-active','upgrade-active-tenant','FAILED','COPYING');
    const index = await legacy.pool.query<{ index_name: string; predicate: string; valid:boolean }>(`SELECT index_class.relname AS index_name,
        pg_get_expr(index_info.indpred,index_info.indrelid) AS predicate,index_info.indisvalid AS valid
      FROM pg_index index_info JOIN pg_class index_class ON index_class.oid=index_info.indexrelid
      WHERE index_info.indrelid='foundation.isolation_migration'::regclass
        AND index_class.relname IN ('isolation_migration_one_active_per_tenant','isolation_migration_recovery')`);
    assert.equal(index.rowCount,2);
    for (const item of index.rows) {
      assert.doesNotMatch(item.predicate,/FAILED/);
      assert.equal(item.valid,true);
    }
    assert.equal((await legacy.pool.query("SELECT state FROM foundation.isolation_migration WHERE id='upgrade-preexisting-active'")).rows[0]?.state,'REQUESTED',
      'the online handoff preserves pre-existing migration rows');
    await assert.rejects(insertIsolationMigration(legacy.pool,'upgrade-failed-duplicate','upgrade-active-tenant','REQUESTED',null),
      { code:'23505' });
  } finally {
    await legacy.close();
  }
});

test('M11 rejects malformed runtime input before consulting the host dataset catalog', async () => {
  const setup = await setupMigration();
  let catalogCalls = 0;
  const api = await import('@ts-foundation/tenant-postgres') as unknown as {
    PgIsolationMigrationService: new (pool: Pool, options: MigrationServiceOptions) => MigrationService;
  };
  const guarded = new api.PgIsolationMigrationService(fixture.pool, {
    provider: {
      async lookupCopy() { return { status: 'NOT_FOUND' }; },
      async copyDataset() { return { status: 'FAILED_NO_EFFECT' }; },
      async lookupRollbackCopy() { return { status: 'NOT_FOUND' }; },
      async copyDatasetBack() { return { status: 'FAILED_NO_EFFECT' }; },
      async verifyDataset() { return { status: 'UNKNOWN' }; },
      async verifyDatasetBack() { return { status: 'UNKNOWN' }; },
      async verifyTarget() { return { status: 'UNKNOWN' }; },
    },
    datasetCatalog: { listDatasetIds() { catalogCalls++; return ['orders']; } },
    clock: { now: () => '2026-11-20T01:00:00.000Z' }, leaseMs: 30_000,
  });

  assert.throws(() => guarded.start(setup.actor, null as unknown as IsolationMigrationInput, 'malformed'),
    (error: unknown) => Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'INVALID_INPUT'));
  assert.throws(() => guarded.start(setup.actor, { ...setup.input, routeSnapshots: null } as unknown as IsolationMigrationInput, 'malformed'),
    (error: unknown) => Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'INVALID_INPUT'));
  assert.equal(catalogCalls, 0);
});

test('M11 database constraints reject duplicate active jobs, mutable snapshots and partial leases', async () => {
  const tenantId = 'isolation-constraints-tenant';
  await fixture.pool.query(
    "INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'migration','ACTIVE','READY','SHARED',1)",
    [tenantId],
  );
  const snapshot = [{ bindingId: 'binding-a', routeId: 'route-a', tenantId, moduleId: 'orders', alias: 'primary',
    sourceId: 'source-a', targetSourceId: 'source-b', bindingVersion: 1, version: 1 }];
  const insert = (id: string, key: string) => fixture.pool.query(
    `INSERT INTO foundation.isolation_migration(id,tenant_id,idempotency_key,payload_hash,authorized_subject_id,
       state,route_snapshots,dataset_ids)
     VALUES($1,$2,$3,$4,'subject-a','REQUESTED',$5::jsonb,'["orders"]'::jsonb)`,
    [id, tenantId, key, 'a'.repeat(64), JSON.stringify(snapshot)],
  );
  await insert('migration-a', 'request-a');
  await assert.rejects(fixture.pool.query("UPDATE foundation.isolation_migration SET state='COMPLETE',version=version+1,updated_at=clock_timestamp() WHERE id='migration-a'"),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514',
    'direct SQL must not skip the migration state machine');
  const otherTenantId = `isolation-cross-tenant-${randomUUID().replaceAll('-', '')}`;
  const otherMigrationId = `isolation-cross-migration-${randomUUID().replaceAll('-', '')}`;
  await fixture.pool.query(
    "INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'migration','ACTIVE','READY','SHARED',1)",
    [otherTenantId],
  );
  await fixture.pool.query(`INSERT INTO foundation.isolation_migration(id,tenant_id,idempotency_key,payload_hash,authorized_subject_id,
      state,route_snapshots,dataset_ids) VALUES($1,$2,$3,$4,'subject-b','REQUESTED',$5::jsonb,'[\"orders\"]'::jsonb)`,
    [otherMigrationId, otherTenantId, `request-${otherMigrationId}`, 'b'.repeat(64), JSON.stringify(snapshot)]);
  await assert.rejects(fixture.pool.query(`INSERT INTO foundation.security_freeze(tenant_id,mode,migration_id)
    VALUES($1,'ALL_FROZEN',$2)`, [tenantId, otherMigrationId]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23503',
    'a tenant freeze must reference a migration owned by the same tenant');
  await assert.rejects(insert('migration-b', 'request-b'),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23505');
  await assert.rejects(fixture.pool.query(
    "UPDATE foundation.isolation_migration SET route_snapshots='[]'::jsonb,version=version+1,updated_at=clock_timestamp() WHERE id='migration-a'",
  ), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
  await assert.rejects(fixture.pool.query(
    "UPDATE foundation.isolation_migration SET owner='worker-without-deadline',version=version+1,updated_at=clock_timestamp() WHERE id='migration-a'",
  ), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23514');
});

test('M11 rejects malformed persisted migration snapshots before returning work to a provider', async () => {
  const setup = await setupMigration();
  const id = `corrupt-migration-${setup.suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.isolation_migration
    (id,tenant_id,idempotency_key,payload_hash,authorized_subject_id,state,route_snapshots,dataset_ids)
    VALUES($1,$2,$3,$4,$5,'REQUESTED',$6::jsonb,$7::jsonb)`,
  [id,setup.tenantId,`corrupt-${setup.suffix}`,'a'.repeat(64),setup.actor.subjectId,
    JSON.stringify([{ unexpected: 'unvalidated snapshot' }]),JSON.stringify(['orders'])]);
  const claim = await setup.service.claim(setup.actor,id,`worker-${setup.suffix}`);
  assert.equal(claim.status,'CLAIMED');
  if (claim.status !== 'CLAIMED') assert.fail('expected malformed job claim');
  await assert.rejects(setup.service.runNext(setup.actor,id,claim.lease),
    (error: unknown) => error instanceof Error && error.message === 'CONFLICT');
  assert.deepEqual(setup.providerCalls(),{ copy: 0, lookup: 0 });
});

test('M11 generic checkpoint cannot forge a terminal state without its required side effects', async () => {
  const setup = await setupMigration();
  await setup.service.start(setup.actor,setup.input,`forged-checkpoint-${setup.suffix}`);
  const claim = await setup.service.claim(setup.actor,setup.migrationId,`worker-${setup.suffix}`);
  assert.equal(claim.status,'CLAIMED');
  if (claim.status !== 'CLAIMED') assert.fail('expected migration lease');
  const repository = new PgIsolationMigrationRepository(fixture.pool,new PgSecurityBarrier(fixture.pool));
  const forged = Object.freeze({ ...createIsolationMigration(setup.input), state: 'COMPLETE' as const,
    version: 2, updatedAt: new Date(Date.now()+60_000).toISOString() }) as unknown as IsolationMigration;
  await assert.rejects(repository.checkpoint(setup.actor,claim.lease,1,forged),
    (error: unknown) => error instanceof Error && error.message === 'CONFLICT');
  assert.deepEqual((await fixture.pool.query('SELECT state,cursor FROM foundation.isolation_migration WHERE id=$1',
    [setup.migrationId])).rows,[{ state:'REQUESTED',cursor:0 }]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rowCount,0);
});

test('M11 generic checkpoint cannot perform side-effect-dependent migration transitions', async () => {
  const setup = await setupMigration();
  const lease = await advanceToAllFrozen(setup);
  const repository = new PgIsolationMigrationRepository(fixture.pool,new PgSecurityBarrier(fixture.pool));
  const current = await repository.loadForExecution(setup.actor,setup.migrationId,lease);
  const switched = advanceIsolationMigration(current,'ROUTES_SWITCHED',new Date(Date.now()+60_000).toISOString());
  await assert.rejects(repository.checkpoint(setup.actor,lease,current.version,switched),
    (error: unknown) => error instanceof Error && error.message === 'CONFLICT');
  assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows,
    [{ state:'ALL_FROZEN' }]);
  assert.deepEqual((await fixture.pool.query('SELECT source_id FROM foundation.data_route WHERE id=$1',[setup.input.routeSnapshots[0]!.routeId])).rows,
    [{ source_id:setup.input.routeSnapshots[0]!.sourceId }]);
  assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows,
    [{ mode:'ALL_FROZEN' }]);

  await setup.service.runNext(setup.actor,setup.migrationId,lease);
  await setup.service.runNext(setup.actor,setup.migrationId,lease);
  await setup.service.runNext(setup.actor,setup.migrationId,lease);
  const verifying = await repository.loadForExecution(setup.actor,setup.migrationId,lease);
  const unfreezing = advanceIsolationMigration(verifying,'UNFROZEN',new Date(Date.now()+60_000).toISOString());
  await assert.rejects(repository.checkpoint(setup.actor,lease,verifying.version,unfreezing),
    (error: unknown) => error instanceof Error && error.message === 'CONFLICT');
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2',
    [setup.tenantId,setup.migrationId])).rowCount,1);
  await setup.service.runNext(setup.actor,setup.migrationId,lease);

  const complete = await repository.loadForExecution(setup.actor,setup.migrationId,lease);
  const rollbackRequested = advanceIsolationMigration(complete,'ROLLBACK_REQUESTED',new Date(Date.now()+60_000).toISOString());
  await assert.rejects(repository.checkpoint(setup.actor,lease,complete.version,rollbackRequested),
    (error: unknown) => error instanceof Error && error.message === 'CONFLICT');
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rowCount,0);

  await fixture.pool.query("UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [setup.migrationId]);
  const rollback = await setup.service.requestRollback(setup.actor,setup.migrationId,`rollback-worker-${setup.suffix}`);
  assert.equal(rollback.status,'CLAIMED');
  if (rollback.status !== 'CLAIMED') assert.fail('expected rollback lease');
  await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease);
  await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease);
  const restoring = await repository.loadForExecution(setup.actor,setup.migrationId,rollback.lease);
  const restored = advanceIsolationMigration(restoring,'ROLLBACK_ROUTES_RESTORED',new Date(Date.now()+60_000).toISOString());
  await assert.rejects(repository.checkpoint(setup.actor,rollback.lease,restoring.version,restored),
    (error: unknown) => error instanceof Error && error.message === 'CONFLICT');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows[0]?.state,
    'ROLLBACK_RESTORING');
  assert.deepEqual((await fixture.pool.query('SELECT source_id FROM foundation.data_route WHERE id=$1',[setup.input.routeSnapshots[0]!.routeId])).rows,
    [{ source_id:setup.input.routeSnapshots[0]!.targetSourceId }]);
  assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows,
    [{ mode:'ALL_FROZEN' }]);
});

test('M11 start rejects a snapshot that omits an active tenant route', async () => {
  const setup = await setupMigration();
  const extraSource = `source-extra-${setup.suffix}`;
  await fixture.pool.query(
    `INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
      VALUES('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true)`, [extraSource],
  );
  const bindingId = `binding-extra-${setup.suffix}`;
  const routeId = `route-extra-${setup.suffix}`;
  await fixture.pool.query(
    "INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version) VALUES($1,$2,'orders','analytics',$3,'TENANT_FIRST',false,'ACTIVE',1)",
    [bindingId,setup.tenantId,extraSource],
  );
  await fixture.pool.query(
    "INSERT INTO foundation.data_route(id,binding_id,binding_version,source_id,matched_rule,version) VALUES($1,$2,1,$3,'EXACT',1)",
    [routeId,bindingId,extraSource],
  );
  await assert.rejects(setup.service.start(setup.actor,setup.input,'incomplete-route-set'),{ code: 'VERSION_CONFLICT' });
});

test('M11 start rejects a supplied route snapshot whose source has no configured secret', async () => {
  const setup = await setupMigration();
  const sourceId = setup.input.routeSnapshots[0]!.sourceId;
  await fixture.pool.query('UPDATE foundation.registry_node SET secret_configured=false WHERE category=\'DATASOURCE\' AND id=$1',[sourceId]);
  await assert.rejects(setup.service.start(setup.actor,setup.input,'unconfigured-source'),{ code:'VERSION_CONFLICT' });
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.isolation_migration WHERE tenant_id=$1',
    [setup.tenantId])).rows[0]?.count,0,'an unconfigured source must not create a migration job');
});

test('M11 start rejects dataset identifiers absent from the host module catalog', async () => {
  const setup = await setupMigration();
  assert.throws(() => setup.service.start(setup.actor,
    { ...setup.input, datasetIds: ['orders','orders.customer_controlled_table'] },'unregistered-dataset'),
  { code: 'INVALID_INPUT' });
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rowCount,0);
});

test('M11 stores an opaque copy receipt atomically and reconciles a provider success after checkpoint loss', async () => {
  const setup = await setupMigration();
  const table = await fixture.pool.query<{ relation: string | null }>(
    "SELECT to_regclass('foundation.isolation_migration_copy_receipt') AS relation",
  );
  assert.equal(table.rows[0]?.relation, 'foundation.isolation_migration_copy_receipt');
  await setup.service.start(setup.actor,setup.input,'copy-recovery-key');
  const claimed = await setup.service.claim(setup.actor,setup.migrationId,'worker-before-crash');
  assert.equal(claimed.status,'CLAIMED');
  if (claimed.status !== 'CLAIMED') assert.fail('expected lease');
  await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease);
  await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease);

  const triggerName = `fail_copy_checkpoint_${setup.suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN IF OLD.state='COPYING' AND NEW.state='VERIFYING' THEN RAISE EXCEPTION 'injected copy checkpoint failure' USING ERRCODE='P0001'; END IF; RETURN NEW; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${triggerName} BEFORE UPDATE ON foundation.isolation_migration FOR EACH ROW
    EXECUTE FUNCTION foundation.${triggerName}()`);
  try {
    await assert.rejects(setup.service.runNext(setup.actor,setup.migrationId,claimed.lease),/injected copy checkpoint failure/);
    assert.deepEqual((await fixture.pool.query('SELECT state,cursor FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows[0],
      { state: 'COPYING', cursor: 0 });
    assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.isolation_migration_copy_receipt WHERE migration_id=$1',[setup.migrationId])).rowCount,0);
    await fixture.pool.query(`DROP TRIGGER ${triggerName} ON foundation.isolation_migration`);
    await fixture.pool.query("UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval '1 millisecond' WHERE id=$1",[setup.migrationId]);
    const takeover = await setup.service.claim(setup.actor,setup.migrationId,'worker-after-crash');
    assert.equal(takeover.status,'CLAIMED');
    if (takeover.status !== 'CLAIMED') assert.fail('expected recovery lease');
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,takeover.lease),
      { status: 'STEP_COMPLETED', step: 'COPY_DATASET' });
    assert.deepEqual(setup.providerCalls(),{ copy: 1, lookup: 2 });
    assert.deepEqual((await fixture.pool.query('SELECT dataset_id,operation_key,receipt_reference FROM foundation.isolation_migration_copy_receipt WHERE migration_id=$1',[setup.migrationId])).rows,
      [{ dataset_id: 'orders', operation_key: `isolation-migration:${setup.migrationId}:copy:orders`, receipt_reference: 'pg-copy-receipt-orders' }]);
    assert.deepEqual((await fixture.pool.query('SELECT state,cursor FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows[0],
      { state: 'VERIFYING', cursor: 0 });
  } finally {
    await fixture.pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON foundation.isolation_migration`);
    await fixture.pool.query(`DROP FUNCTION IF EXISTS foundation.${triggerName}()`);
  }
});

test('M11 keeps the old route frozen when a later dataset copy fails or becomes UNKNOWN', async () => {
  for (const outcome of ['FAILED_NO_EFFECT','UNKNOWN'] as const) {
    const setup = await setupMigration(['orders','invoices'],{ invoices: outcome });
    await setup.service.start(setup.actor,setup.input,`multi-copy-${outcome}`);
    const claimed = await setup.service.claim(setup.actor,setup.migrationId,`worker-${outcome}`);
    assert.equal(claimed.status,'CLAIMED');
    if (claimed.status !== 'CLAIMED') assert.fail('expected lease');
    await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease);
    await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease);
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease),
      { status: 'STEP_COMPLETED', step: 'COPY_DATASET' });
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.isolation_migration_copy_receipt WHERE migration_id=$1',[setup.migrationId])).rows[0]?.count,1);
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease),
      outcome === 'UNKNOWN' ? { status: 'UNKNOWN', step: 'COPY_DATASET' } : { status: 'FAILED', step: 'COPY_DATASET' });
    const expectedState = outcome === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED';
    assert.equal((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows[0]?.state,expectedState);
    assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows[0],
      { mode: 'WRITE_FROZEN' });
    assert.equal((await fixture.pool.query('SELECT source_id FROM foundation.data_route WHERE binding_id=$1',[setup.input.routeSnapshots[0]!.bindingId])).rows[0]?.source_id,
      setup.input.routeSnapshots[0]!.sourceId);
    assert.equal(setup.providerCopyCount('orders'),1);
    assert.equal(setup.providerCopyCount('invoices'),1);
  }
});

test('M11 requires an explicit authorized retry and resumes the exact failed phase', async () => {
  const outcomes: Record<string,'CONFIRMED'|'UNKNOWN'|'FAILED_NO_EFFECT'> = { orders: 'FAILED_NO_EFFECT' };
  const setup = await setupMigration(['orders'],outcomes);
  await setup.service.start(setup.actor,setup.input,'explicit-retry');
  const first = await setup.service.claim(setup.actor,setup.migrationId,'worker-first');
  assert.equal(first.status,'CLAIMED');
  if (first.status !== 'CLAIMED') assert.fail('expected first lease');
  await setup.service.runNext(setup.actor,setup.migrationId,first.lease);
  await setup.service.runNext(setup.actor,setup.migrationId,first.lease);
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,first.lease),
    { status:'FAILED',step:'COPY_DATASET' });
  assert.deepEqual((await fixture.pool.query('SELECT state,resume_state,cursor FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows[0],
    { state:'FAILED',resume_state:'COPYING',cursor:0 });
  assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows[0],
    { mode:'WRITE_FROZEN' });
  outcomes.orders = 'CONFIRMED';
  await fixture.pool.query("UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[setup.migrationId]);
  const retryLease = await setup.service.claim(setup.actor,setup.migrationId,'worker-retry');
  assert.equal(retryLease.status,'CLAIMED');
  if (retryLease.status !== 'CLAIMED') assert.fail('expected explicit retry lease');
  await setup.service.retryFailed(setup.actor,setup.migrationId,retryLease.lease);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows[0]?.state,'COPYING');
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,retryLease.lease),
    { status:'STEP_COMPLETED',step:'COPY_DATASET' });
  assert.equal(setup.providerCopyCount('orders'),2);
});

test('M11 records authorization revoked after provider success and reconciles the receipt without repeating the copy', async () => {
  const setup = await setupMigration();
  await setup.service.start(setup.actor,setup.input,'revoke-after-provider-effect');
  const first = await setup.service.claim(setup.actor,setup.migrationId,'worker-before-revoke');
  assert.equal(first.status,'CLAIMED');
  if (first.status !== 'CLAIMED') assert.fail('expected lease');
  await setup.service.runNext(setup.actor,setup.migrationId,first.lease);
  await setup.service.runNext(setup.actor,setup.migrationId,first.lease);
  setup.afterCopyConfirmed(async () => {
    await fixture.pool.query('DELETE FROM foundation.administrator WHERE subject_id=$1',[setup.actor.subjectId]);
  });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,first.lease),{ status:'BLOCKED_AUTH' });
  assert.deepEqual((await fixture.pool.query('SELECT state,resume_state,cursor FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows[0],
    { state:'BLOCKED_AUTH',resume_state:'COPYING',cursor:0 });
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.isolation_migration_copy_receipt WHERE migration_id=$1',[setup.migrationId])).rowCount,0);
  assert.equal(setup.providerCopyCount('orders'),1);

  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',ARRAY['tenant:isolation-migrate'],false,'ACTIVE',1)",
    [`migration-admin-restored-${setup.suffix}`,setup.actor.subjectId]);
  await fixture.pool.query("UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[setup.migrationId]);
  const successor = await setup.service.claim(setup.actor,setup.migrationId,'worker-after-regrant');
  assert.equal(successor.status,'CLAIMED');
  if (successor.status !== 'CLAIMED') assert.fail('expected successor lease');
  await setup.service.resumeAuthorization(setup.actor,setup.migrationId,successor.lease);
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,successor.lease),
    { status:'STEP_COMPLETED',step:'COPY_DATASET' });
  assert.equal(setup.providerCopyCount('orders'),1,'confirmed provider action must be reconciled from its stable operation key');
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM foundation.isolation_migration_copy_receipt WHERE migration_id=$1',[setup.migrationId])).rows[0]?.count,1);
});

test('M11 refuses route progress when the final dataset proof mismatches', async () => {
  const setup = await setupMigration(['orders','invoices'],{}, { invoices: 'MISMATCH' });
  await setup.service.start(setup.actor,setup.input,'multi-verify');
  const claimed = await setup.service.claim(setup.actor,setup.migrationId,'verify-worker');
  assert.equal(claimed.status,'CLAIMED');
  if (claimed.status !== 'CLAIMED') assert.fail('expected lease');
  for (let step=0;step<4;step++) await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease);
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease),
    { status: 'STEP_COMPLETED', step: 'VERIFY_DATASET' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease),
    { status: 'FAILED', step: 'VERIFY_DATASET' });
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows[0]?.state,'FAILED');
  assert.equal((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows[0]?.mode,'WRITE_FROZEN');
  assert.equal((await fixture.pool.query('SELECT source_id FROM foundation.data_route WHERE binding_id=$1',[setup.input.routeSnapshots[0]!.bindingId])).rows[0]?.source_id,
    setup.input.routeSnapshots[0]!.sourceId);
});

test('M11 persists ALL_FROZEN then atomically switches the route and migration state', async () => {
  const setup = await setupMigration();
  await addSecondRoute(setup);
  const lease = await advanceToAllFrozen(setup);
  const freeze = await fixture.pool.query<{ mode: string }>(
    'SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2',[setup.tenantId,setup.migrationId]);
  assert.deepEqual(freeze.rows,[{ mode: 'ALL_FROZEN' }]);
  const before = await fixture.pool.query<{ source_id: string; version: number }>(
    'SELECT source_id,version FROM foundation.data_route WHERE id=ANY($1::text[]) ORDER BY id',
    [setup.input.routeSnapshots.map(snapshot => snapshot.routeId)]);
  assert.deepEqual(before.rows,setup.input.routeSnapshots.map(snapshot => ({ source_id: snapshot.sourceId, version: 1 }))
    .sort((a,b) => a.source_id.localeCompare(b.source_id)));

  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease), { status: 'STEP_COMPLETED', step: 'SWITCH_ROUTES' });
  const after = await fixture.pool.query<{ route_id: string; source_id: string; version: number; binding_version: number }>(
    'SELECT id AS route_id,source_id,version,binding_version::int AS binding_version FROM foundation.data_route WHERE id=ANY($1::text[]) ORDER BY id',
    [setup.input.routeSnapshots.map(snapshot => snapshot.routeId)]);
  assert.deepEqual(after.rows,setup.input.routeSnapshots.map(snapshot => ({ route_id: snapshot.routeId, source_id: snapshot.targetSourceId,
    version: 2, binding_version: 2 })).sort((a,b) => a.route_id.localeCompare(b.route_id)));
  for (const snapshot of setup.input.routeSnapshots) {
    const resolved = await resolveRoute(fixture.pool.query.bind(fixture.pool),
      { tenantId: snapshot.tenantId, moduleId: snapshot.moduleId, alias: snapshot.alias, expectedVersion: 2 });
    assert.equal(resolved.routeId,snapshot.routeId);
    assert.equal(resolved.sourceId,snapshot.targetSourceId);
    assert.equal(resolved.version,2);
  }
  const firstSnapshot = setup.input.routeSnapshots[0]!;
  const newRoute = await resolveRoute(fixture.pool.query.bind(fixture.pool),
    { tenantId: firstSnapshot.tenantId, moduleId: firstSnapshot.moduleId, alias: firstSnapshot.alias, expectedVersion: 2 });
  const closedSources: string[] = [];
  const pools = new PgRoutePoolManager(route => ({ async end() { closedSources.push(route.sourceId); } }) as unknown as Pool);
  let oldLeaseStarted!: () => void;
  let releaseOldLease!: () => void;
  const oldStarted = new Promise<void>(resolve => { oldLeaseStarted = resolve; });
  const releaseOld = new Promise<void>(resolve => { releaseOldLease = resolve; });
  const oldLease = pools.withPool({ routeId: firstSnapshot.routeId, tenantId: firstSnapshot.tenantId, sourceId: firstSnapshot.sourceId,
    version: 1, matchedRule: 'EXACT' },async () => { oldLeaseStarted(); await releaseOld; });
  await oldStarted;
  await pools.withPool(newRoute,async () => undefined);
  assert.deepEqual(closedSources,[],'old route pool must remain open while its lease is active');
  releaseOldLease();
  await oldLease;
  assert.deepEqual(closedSources,[firstSnapshot.sourceId]);
  await pools.close();
  const state = await fixture.pool.query<{ state: string; version: number }>(
    'SELECT state,version::int AS version FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId]);
  assert.deepEqual(state.rows,[{ state: 'SWITCHED', version: 6 }]);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND action='ISOLATION_MIGRATION_SWITCHED'",
    [setup.migrationId])).rowCount,1);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.outbox WHERE aggregate_id=$1 AND type='ISOLATION_MIGRATION_SWITCHED'",
    [setup.migrationId])).rowCount,1);
});

test('T41 the same scoped read uses the source during COPY and the target after SWITCH, while stale route versions fail before pool creation', async () => {
  await fixture.pool.query('CREATE TABLE public.m11_rows(tenant_id text NOT NULL,id text NOT NULL,payload text NOT NULL,PRIMARY KEY(tenant_id,id))');
  const target = await createPgFixture();
  let data: PgScopedDataService | undefined;
  let roleName: string | undefined;
  try {
    await target.pool.query('CREATE TABLE public.m11_rows(tenant_id text NOT NULL,id text NOT NULL,payload text NOT NULL,PRIMARY KEY(tenant_id,id))');
    const setup = await setupMigration(['orders'],{},{},createPgCopyProvider(fixture.pool,target.pool));
    roleName = `m11_reader_${setup.suffix}`;
    await fixture.pool.query(`CREATE ROLE ${roleName} LOGIN NOSUPERUSER NOBYPASSRLS`);
    for (const pool of [fixture.pool,target.pool]) {
      await pool.query(`ALTER TABLE public.m11_rows ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.m11_rows FORCE ROW LEVEL SECURITY;
        CREATE POLICY m11_tenant_scope ON public.m11_rows
          USING (tenant_id=current_setting('foundation.tenant_id',true))
          WITH CHECK (tenant_id=current_setting('foundation.tenant_id',true));
        GRANT SELECT ON public.m11_rows TO ${roleName}`);
    }
    await fixture.pool.query('INSERT INTO public.m11_rows(tenant_id,id,payload) VALUES($1,$2,$3),($4,$2,$5)',
      [setup.tenantId,'same-id','source-during-copy','foreign','foreign-row']);
    const openedSources: string[] = [];
    data = new PgScopedDataService(fixture.pool,{createPool:route => {
      openedSources.push(route.sourceId);
      const destination = route.sourceId === setup.input.routeSnapshots[0]!.sourceId ? fixture :
        route.sourceId === setup.input.routeSnapshots[0]!.targetSourceId ? target : undefined;
      assert.ok(destination,'the host must have an explicit pool mapping for each registered route source');
      return new Pool({...destination.pool.options,user:roleName!,max:1});
    }});

    await setup.service.start(setup.actor,setup.input,`t41-route-copy-${setup.suffix}`);
    const claim = await setup.service.claim(setup.actor,setup.migrationId,`t41-route-worker-${setup.suffix}`);
    assert.equal(claim.status,'CLAIMED');
    if (claim.status !== 'CLAIMED') assert.fail('expected migration lease');
    for (const step of ['FREEZE_WRITES','START_COPY','COPY_DATASET'] as const) {
      assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,claim.lease),{status:'STEP_COMPLETED',step});
    }

    const request = {moduleId:'orders',alias:'primary',expectedVersion:1};
    const readDuringCopy = await data.runScopedTransaction(setup.actor,
      {targetTenantId:setup.tenantId,resource:'orders',action:'read'},'READ',request,
      async query => (await query("SELECT payload FROM public.m11_rows WHERE id='same-id'")).rows);
    assert.deepEqual(readDuringCopy,[{payload:'source-during-copy'}],
      'WRITE_FROZEN must continue to route an authorized read to the old physical source');
    assert.deepEqual(openedSources,[setup.input.routeSnapshots[0]!.sourceId]);

    for (const step of ['VERIFY_DATASET','SWITCH_ROUTES','START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'] as const) {
      assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,claim.lease),{status:'STEP_COMPLETED',step});
    }
    await target.pool.query('INSERT INTO public.m11_rows(tenant_id,id,payload) VALUES($1,$2,$3)',
      [setup.tenantId,'target-only-after-switch','dedicated-after-switch']);
    const readAfterSwitch = await data.runScopedTransaction(setup.actor,
      {targetTenantId:setup.tenantId,resource:'orders',action:'read'},'READ',
      {moduleId:'orders',alias:'primary',expectedVersion:2},
      async query => (await query("SELECT payload FROM public.m11_rows WHERE id='target-only-after-switch'")).rows);
    assert.deepEqual(readAfterSwitch,[{payload:'dedicated-after-switch'}],
      'a fresh request after switch must open and read only the target source');
    assert.deepEqual(openedSources,[setup.input.routeSnapshots[0]!.sourceId,setup.input.routeSnapshots[0]!.targetSourceId]);

    await assert.rejects(data.runScopedTransaction(setup.actor,
      {targetTenantId:setup.tenantId,resource:'orders',action:'read'},'READ',request,
      async () => assert.fail('a cached pre-switch route version must not reach either database')),
    {code:'VERSION_CONFLICT'});
    assert.equal(openedSources.length,2,'a stale pre-switch route must be rejected before creating another pool');
    assert.equal((await fixture.pool.query("SELECT 1 FROM public.m11_rows WHERE tenant_id=$1 AND id='target-only-after-switch'",
      [setup.tenantId])).rowCount,0,'the source database must not contain data created only after the switch');
  } finally {
    await data?.close();
    if (roleName) {
      await fixture.pool.query(`DROP OWNED BY ${roleName}`).catch(() => undefined);
      await target.pool.query(`DROP OWNED BY ${roleName}`).catch(() => undefined);
    }
    await target.pool.query('DROP TABLE IF EXISTS public.m11_rows');
    await target.close();
    await fixture.pool.query('DROP TABLE IF EXISTS public.m11_rows');
    if (roleName) await fixture.pool.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => undefined);
  }
});

test('M11 refuses to unfreeze when the switched target is unreachable or its proof mismatches', async () => {
  for (const outcome of ['UNKNOWN','MISMATCH'] as const) {
    const setup = await setupMigration(['orders'], {}, {}, undefined, outcome);
    const lease = await advanceToAllFrozen(setup);
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),
      { status: 'STEP_COMPLETED', step: 'SWITCH_ROUTES' });
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),
      { status: 'STEP_COMPLETED', step: 'START_TARGET_VERIFY' });
    const result = await setup.service.runNext(setup.actor,setup.migrationId,lease);
    if (outcome === 'UNKNOWN') assert.deepEqual(result,{ status: 'UNKNOWN', step: 'VERIFY_TARGET' });
    else assert.deepEqual(result,{ status: 'FAILED', step: 'VERIFY_TARGET' });
    assert.deepEqual((await fixture.pool.query<{ state: string; mode: string }>(
      `SELECT m.state,f.mode FROM foundation.isolation_migration m JOIN foundation.security_freeze f
        ON f.tenant_id=m.tenant_id AND f.migration_id=m.id WHERE m.id=$1`,[setup.migrationId])).rows,
    [{ state: outcome === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED', mode: 'ALL_FROZEN' }]);
    assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND action=\'ISOLATION_MIGRATION_COMPLETE\'',
      [setup.migrationId])).rowCount,0);
  }
});

test('M11 removes only its own freeze after target verification and completes atomically', async () => {
  const setup = await setupMigration();
  const lease = await advanceToAllFrozen(setup);
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),
    { status: 'STEP_COMPLETED', step: 'SWITCH_ROUTES' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),
    { status: 'STEP_COMPLETED', step: 'START_TARGET_VERIFY' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),
    { status: 'STEP_COMPLETED', step: 'VERIFY_TARGET' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),
    { status: 'STEP_COMPLETED', step: 'UNFREEZE' });
  assert.deepEqual((await fixture.pool.query<{ state: string }>(
    'SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows,[{ state: 'COMPLETE' }]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2',
    [setup.tenantId,setup.migrationId])).rowCount,0);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND action='ISOLATION_MIGRATION_COMPLETE'",
    [setup.migrationId])).rowCount,1);
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.outbox WHERE aggregate_id=$1 AND type='ISOLATION_MIGRATION_COMPLETE'",
    [setup.migrationId])).rowCount,1);
});

test('M11 reverses post-switch target writes, verifies them and restores all routes atomically', async () => {
  await fixture.pool.query('CREATE TABLE public.m11_rows(tenant_id text NOT NULL,id text NOT NULL,payload text NOT NULL,PRIMARY KEY(tenant_id,id))');
  const target = await createPgFixture();
  try {
    await target.pool.query('CREATE TABLE public.m11_rows(tenant_id text NOT NULL,id text NOT NULL,payload text NOT NULL,PRIMARY KEY(tenant_id,id))');
    const setup = await setupMigration(['orders'],{},{},createPgCopyProvider(fixture.pool,target.pool));
    await fixture.pool.query('INSERT INTO public.m11_rows(tenant_id,id,payload) VALUES($1,$2,$3)',
      [setup.tenantId,'rollback-row','before-switch']);
    const firstLease = await advanceToAllFrozen(setup);
    for (const step of ['SWITCH_ROUTES','START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'] as const) {
      assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,firstLease),
        { status: 'STEP_COMPLETED', step });
    }
    await target.pool.query('UPDATE public.m11_rows SET payload=$3 WHERE tenant_id=$1 AND id=$2',
      [setup.tenantId,'rollback-row','written-after-switch']);
    await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
      [setup.migrationId]);
    const rollback = await setup.service.requestRollback(setup.actor,setup.migrationId,`rollback-worker-${setup.suffix}`);
    assert.equal(rollback.status,'CLAIMED');
    if (rollback.status !== 'CLAIMED') assert.fail('expected rollback lease');
    assert.deepEqual((await fixture.pool.query<{ state: string; mode: string }>(
      `SELECT m.state,f.mode FROM foundation.isolation_migration m JOIN foundation.security_freeze f
        ON f.tenant_id=m.tenant_id AND f.migration_id=m.id WHERE m.id=$1`,[setup.migrationId])).rows,
      [{ state: 'ROLLBACK_COPYING', mode: 'ALL_FROZEN' }]);
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),
      { status: 'STEP_COMPLETED', step: 'ROLLBACK_COPY_DATASET' });
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),
      { status: 'STEP_COMPLETED', step: 'ROLLBACK_VERIFY_DATASET' });
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),
      { status: 'STEP_COMPLETED', step: 'RESTORE_ROUTES' });
    assert.deepEqual((await fixture.pool.query<{ payload: string }>(
      'SELECT payload FROM public.m11_rows WHERE tenant_id=$1 AND id=$2',[setup.tenantId,'rollback-row'])).rows,
      [{ payload: 'written-after-switch' }]);
    assert.deepEqual((await fixture.pool.query<{ state: string }>(
      'SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows,[{ state: 'ROLLED_BACK' }]);
    assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2',
      [setup.tenantId,setup.migrationId])).rowCount,0);
    const route = await fixture.pool.query<{ binding_source: string; route_source: string; binding_version: number; route_version: number }>(
      `SELECT b.source_id AS binding_source,r.source_id AS route_source,b.version::int AS binding_version,r.version AS route_version
        FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id WHERE b.id=$1`,
      [setup.input.routeSnapshots[0]!.bindingId]);
    assert.deepEqual(route.rows,[{ binding_source: setup.input.routeSnapshots[0]!.sourceId,
      route_source: setup.input.routeSnapshots[0]!.sourceId,binding_version: 3,route_version: 3 }]);
    assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND action='ISOLATION_MIGRATION_ROLLED_BACK'",
      [setup.migrationId])).rowCount,1);
    assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.outbox WHERE aggregate_id=$1 AND type='ISOLATION_MIGRATION_ROLLED_BACK'",
      [setup.migrationId])).rowCount,1);
  } finally {
    await target.close();
    await fixture.pool.query('DROP TABLE IF EXISTS public.m11_rows');
  }
});

test('M11 keeps routes frozen when reverse copy outcome is UNKNOWN and never blindly repeats it', async () => {
  const setup = await setupMigration(['orders'],{},{},undefined,'VERIFIED','UNKNOWN');
  const firstLease = await advanceToAllFrozen(setup);
  for (const step of ['SWITCH_ROUTES','START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'] as const) {
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,firstLease),{ status: 'STEP_COMPLETED', step });
  }
  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
    [setup.migrationId]);
  const rollback = await setup.service.requestRollback(setup.actor,setup.migrationId,`rollback-worker-${setup.suffix}`);
  assert.equal(rollback.status,'CLAIMED');
  if (rollback.status !== 'CLAIMED') assert.fail('expected rollback lease');
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),
    { status: 'UNKNOWN', step: 'ROLLBACK_COPY_DATASET' });
  assert.deepEqual(await fixture.pool.query<{ state: string; mode: string }>(
    `SELECT m.state,f.mode FROM foundation.isolation_migration m JOIN foundation.security_freeze f
      ON f.tenant_id=m.tenant_id AND f.migration_id=m.id WHERE m.id=$1`,[setup.migrationId]).then(result => result.rows),
    [{ state: 'UNKNOWN', mode: 'ALL_FROZEN' }]);
  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
    [setup.migrationId]);
  const successor = await setup.service.claim(setup.actor,setup.migrationId,`successor-${setup.suffix}`);
  assert.equal(successor.status,'CLAIMED');
  if (successor.status !== 'CLAIMED') assert.fail('expected successor lease');
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,successor.lease),
    { status: 'UNKNOWN', step: 'ROLLBACK_COPY_DATASET' });
  assert.equal(setup.rollbackCopyCount('orders'),1);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2',
    [setup.tenantId,setup.migrationId])).rowCount,1);
});

test('M11 reconciles a confirmed reverse copy after its receipt checkpoint transaction fails', async () => {
  const setup = await setupMigration();
  const firstLease = await advanceToAllFrozen(setup);
  for (const step of ['SWITCH_ROUTES','START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'] as const) {
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,firstLease),{ status: 'STEP_COMPLETED', step });
  }
  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
    [setup.migrationId]);
  const rollback = await setup.service.requestRollback(setup.actor,setup.migrationId,`rollback-worker-${setup.suffix}`);
  assert.equal(rollback.status,'CLAIMED');
  if (rollback.status !== 'CLAIMED') assert.fail('expected rollback lease');
  const name = `fail_rollback_receipt_${setup.suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${name}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN RAISE EXCEPTION 'injected rollback receipt failure' USING ERRCODE='P0001'; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON foundation.isolation_migration_rollback_receipt
    FOR EACH ROW EXECUTE FUNCTION foundation.${name}()`);
  try {
    await assert.rejects(setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),/injected rollback receipt failure/);
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${name} ON foundation.isolation_migration_rollback_receipt`);
    await fixture.pool.query(`DROP FUNCTION foundation.${name}()`);
  }
  assert.equal(setup.rollbackCopyCount('orders'),1);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.isolation_migration_rollback_receipt WHERE migration_id=$1',
    [setup.migrationId])).rowCount,0);
  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
    [setup.migrationId]);
  const successor = await setup.service.claim(setup.actor,setup.migrationId,`rollback-successor-${setup.suffix}`);
  assert.equal(successor.status,'CLAIMED');
  if (successor.status !== 'CLAIMED') assert.fail('expected successor lease');
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,successor.lease),
    { status: 'STEP_COMPLETED', step: 'ROLLBACK_COPY_DATASET' });
  assert.equal(setup.rollbackCopyCount('orders'),1,'provider reverse copy must not be repeated after confirmed lookup');
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.isolation_migration_rollback_receipt WHERE migration_id=$1',
    [setup.migrationId])).rowCount,1);
});

test('M11 keeps the target route and ALL_FROZEN when reverse dataset proof mismatches', async () => {
  const setup = await setupMigration(['orders'],{},{},undefined,'VERIFIED','CONFIRMED','MISMATCH');
  const firstLease = await advanceToAllFrozen(setup);
  for (const step of ['SWITCH_ROUTES','START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'] as const) {
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,firstLease),{ status: 'STEP_COMPLETED', step });
  }
  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
    [setup.migrationId]);
  const rollback = await setup.service.requestRollback(setup.actor,setup.migrationId,`rollback-worker-${setup.suffix}`);
  assert.equal(rollback.status,'CLAIMED');
  if (rollback.status !== 'CLAIMED') assert.fail('expected rollback lease');
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),
    { status: 'STEP_COMPLETED', step: 'ROLLBACK_COPY_DATASET' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),
    { status: 'FAILED', step: 'ROLLBACK_VERIFY_DATASET' });
  assert.deepEqual((await fixture.pool.query<{ state: string; mode: string; source_id: string }>(
    `SELECT m.state,f.mode,r.source_id FROM foundation.isolation_migration m
      JOIN foundation.security_freeze f ON f.tenant_id=m.tenant_id AND f.migration_id=m.id
      JOIN foundation.data_route r ON r.id=(m.route_snapshots->0->>'routeId') WHERE m.id=$1`,[setup.migrationId])).rows,
    [{ state: 'FAILED', mode: 'ALL_FROZEN', source_id: setup.input.routeSnapshots[0]!.targetSourceId }]);
});

test('M11 rolls route restoration, freeze removal and terminal audit back as one transaction', async () => {
  const setup = await setupMigration();
  Object.assign(setup.input,{ targetIsolationMode:'DEDICATED',expectedTenantVersion:1 });
  const firstLease = await advanceToAllFrozen(setup);
  for (const step of ['SWITCH_ROUTES','START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'] as const) {
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,firstLease),{ status: 'STEP_COMPLETED', step });
  }
  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
    [setup.migrationId]);
  const rollback = await setup.service.requestRollback(setup.actor,setup.migrationId,`rollback-worker-${setup.suffix}`);
  assert.equal(rollback.status,'CLAIMED');
  if (rollback.status !== 'CLAIMED') assert.fail('expected rollback lease');
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),
    { status: 'STEP_COMPLETED', step: 'ROLLBACK_COPY_DATASET' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),
    { status: 'STEP_COMPLETED', step: 'ROLLBACK_VERIFY_DATASET' });
  const name = `fail_rollback_audit_${setup.suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${name}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN IF NEW.action='ISOLATION_MIGRATION_ROLLED_BACK' THEN RAISE EXCEPTION 'injected rollback audit failure' USING ERRCODE='P0001'; END IF; RETURN NEW; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON foundation.audit FOR EACH ROW EXECUTE FUNCTION foundation.${name}()`);
  try {
    await assert.rejects(setup.service.runNext(setup.actor,setup.migrationId,rollback.lease),/injected rollback audit failure/);
    assert.deepEqual((await fixture.pool.query<{ state: string; mode: string; source_id: string }>(
      `SELECT m.state,f.mode,r.source_id FROM foundation.isolation_migration m
        JOIN foundation.security_freeze f ON f.tenant_id=m.tenant_id AND f.migration_id=m.id
        JOIN foundation.data_route r ON r.id=(m.route_snapshots->0->>'routeId') WHERE m.id=$1`,[setup.migrationId])).rows,
      [{ state: 'ROLLBACK_RESTORING', mode: 'ALL_FROZEN', source_id: setup.input.routeSnapshots[0]!.targetSourceId }]);
    assert.deepEqual((await fixture.pool.query<{isolation_mode:string;version:number}>(
      'SELECT isolation_mode,version FROM foundation.tenant WHERE id=$1',[setup.tenantId])).rows,
      [{ isolation_mode:'DEDICATED',version:2 }], 'failed rollback must keep the published mode with the still-published target route');
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${name} ON foundation.audit`);
    await fixture.pool.query(`DROP FUNCTION foundation.${name}()`);
  }
});

test('M11 records authorization loss without dispatch and lets a newly authorized subject resume the saved step', async () => {
  const setup = await setupMigration();
  const lease = await advanceToAllFrozen(setup);
  const callsBeforeRevocation = setup.providerCalls();
  await fixture.pool.query('DELETE FROM foundation.administrator WHERE subject_id=$1',[setup.actor.subjectId]);
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),{ status: 'BLOCKED_AUTH' });
  assert.deepEqual(setup.providerCalls(),callsBeforeRevocation,'revoked worker must not call the provider');
  assert.deepEqual((await fixture.pool.query<{ state: string; resume_state: string }>(
    'SELECT state,resume_state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows,
    [{ state: 'BLOCKED_AUTH', resume_state: 'ALL_FROZEN' }]);
  assert.deepEqual((await fixture.pool.query<{ mode: string }>(
    'SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2',[setup.tenantId,setup.migrationId])).rows,
    [{ mode: 'ALL_FROZEN' }]);

  const successorSubject = `isolation-successor-${setup.suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(successorSubject);
  const credential = await identity.issueSession(successorSubject,60_000);
  const successorActor = await new TenantContextFactory(identity,{ async assertCanSelect() {} }).create(credential,setup.tenantId);
  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version) VALUES($1,$2,'PLATFORM',ARRAY['tenant:isolation-migrate'],false,'ACTIVE',1)",
    [`migration-successor-${setup.suffix}`,successorSubject]);
  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 second\' WHERE id=$1',
    [setup.migrationId]);
  const claimed = await setup.service.claim(successorActor,setup.migrationId,`successor-worker-${setup.suffix}`);
  assert.equal(claimed.status,'CLAIMED');
  if (claimed.status !== 'CLAIMED') assert.fail('expected successor lease');
  await setup.service.resumeAuthorization(successorActor,setup.migrationId,claimed.lease);
  assert.deepEqual(await setup.service.runNext(successorActor,setup.migrationId,claimed.lease),
    { status: 'STEP_COMPLETED', step: 'SWITCH_ROUTES' });
  assert.deepEqual(setup.providerCalls(),callsBeforeRevocation,'resume must continue from persistent state without repeating prior provider calls');
  assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND action='ISOLATION_MIGRATION_BLOCKED_AUTH'",
    [setup.migrationId])).rowCount,1);
});

test('M11 records post-provider authorization loss for the same attempt after its lease expires', async () => {
  const setup = await setupMigration();
  await setup.service.start(setup.actor,setup.input,`expired-auth-${setup.suffix}`);
  const claimed = await setup.service.claim(setup.actor,setup.migrationId,`expired-auth-worker-${setup.suffix}`);
  assert.equal(claimed.status,'CLAIMED');
  if (claimed.status !== 'CLAIMED') assert.fail('expected migration lease');
  await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease);
  await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease);
  setup.afterCopyConfirmed(async () => {
    await fixture.pool.query("UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [setup.migrationId]);
    await fixture.pool.query('DELETE FROM foundation.administrator WHERE subject_id=$1',[setup.actor.subjectId]);
  });

  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,claimed.lease),{ status:'BLOCKED_AUTH' });
  assert.deepEqual((await fixture.pool.query('SELECT state,resume_state,cursor FROM foundation.isolation_migration WHERE id=$1',
    [setup.migrationId])).rows,[{ state:'BLOCKED_AUTH',resume_state:'COPYING',cursor:0 }]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.isolation_migration_copy_receipt WHERE migration_id=$1',
    [setup.migrationId])).rowCount,0);
  assert.equal(setup.providerCopyCount('orders'),1);
  assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows,
    [{ mode:'WRITE_FROZEN' }]);
});

test('M11 reauthorizes idempotent authorization-loss recording while preserving expired-lease recovery', async () => {
  const setup = await setupMigration();
  const lease = await advanceToAllFrozen(setup);
  const repository = new PgIsolationMigrationRepository(fixture.pool,new PgSecurityBarrier(fixture.pool));
  await fixture.pool.query("UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [setup.migrationId]);
  await fixture.pool.query('DELETE FROM foundation.administrator WHERE subject_id=$1',[setup.actor.subjectId]);

  assert.equal(await repository.recordAuthorizationLoss(setup.actor,setup.migrationId,lease),true,
    'the matching attempt may persist authorization loss after its lease expires');
  await assert.rejects(repository.recordAuthorizationLoss(setup.actor,setup.migrationId,lease),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'FORBIDDEN');

  await fixture.pool.query("INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)\n    VALUES($1,$2,'PLATFORM',ARRAY['tenant:isolation-migrate'],false,'ACTIVE',1)",
    [`migration-reauthorized-${setup.suffix}`,setup.actor.subjectId]);
  assert.equal(await repository.recordAuthorizationLoss(setup.actor,setup.migrationId,lease),true,
    'an authorized caller retains the idempotent result');
});

test('M11 copies and verifies only the migrating tenant rows across real PostgreSQL databases', async () => {
  const target = await createPgFixture();
  try {
    await fixture.pool.query('CREATE TABLE public.m11_rows(tenant_id text NOT NULL,id text NOT NULL,payload text NOT NULL,PRIMARY KEY(tenant_id,id))');
    await target.pool.query('CREATE TABLE public.m11_rows(tenant_id text NOT NULL,id text NOT NULL,payload text NOT NULL,PRIMARY KEY(tenant_id,id))');
    const provider = createPgCopyProvider(fixture.pool,target.pool);
    const setup = await setupMigration(['orders'],{}, {},provider);
    const forwardInput: IsolationMigrationInput = { ...setup.input, targetIsolationMode:'DEDICATED', expectedTenantVersion:1 };
    const otherTenant = `other-${setup.suffix}`;
    await fixture.pool.query('INSERT INTO public.m11_rows(tenant_id,id,payload) VALUES($1,$2,$3),($4,$2,$5)',
      [setup.tenantId,'same-primary-key','migrating-tenant',otherTenant,'neighbor-tenant']);
    const lease = await advanceToAllFrozen(setup,forwardInput);
    assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),
      { status: 'STEP_COMPLETED', step: 'SWITCH_ROUTES' });

    assert.deepEqual((await target.pool.query('SELECT tenant_id,id,payload FROM public.m11_rows ORDER BY tenant_id')).rows,
      [{ tenant_id: setup.tenantId, id: 'same-primary-key', payload: 'migrating-tenant' }]);
    const resolved = await resolveRoute(fixture.pool.query.bind(fixture.pool),
      { tenantId: setup.tenantId, moduleId: 'orders', alias: 'primary', expectedVersion: 2 });
    assert.equal(resolved.sourceId,setup.input.routeSnapshots[0]!.targetSourceId);
    const routePool = new Pool({ ...target.pool.options, max: 1 });
    const pools = new PgRoutePoolManager(() => routePool);
    try {
      const rows = await pools.withPool(resolved,pool => pool.query<{ payload: string }>(
        'SELECT payload FROM public.m11_rows WHERE tenant_id=$1 AND id=$2',[setup.tenantId,'same-primary-key']));
      assert.deepEqual(rows.rows,[{ payload: 'migrating-tenant' }]);
      assert.equal((await routePool.query('SELECT 1 FROM public.m11_rows WHERE tenant_id=$1',[otherTenant])).rowCount,0);
    } finally {
      await pools.close();
    }

    // Exercise the opposite direction through a second durable workflow. The first
    // provider copied SHARED -> DEDICATED; this provider treats that dedicated DB as
    // its source and the original shared DB as its target.
    for (const step of ['START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'] as const) {
      assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease),
        { status:'STEP_COMPLETED',step });
    }
    await target.pool.query('INSERT INTO public.m11_rows(tenant_id,id,payload) VALUES($1,$2,$3)',
      [setup.tenantId,'dedicated-only-write','created-after-first-switch']);

    const original = setup.input.routeSnapshots[0]!;
    const reverseId = `reverse-isolation-migration-${setup.suffix}`;
    const currentRoute = (await fixture.pool.query<{bindingVersion:number;version:number;sourceId:string}>(
      `SELECT b.version::int AS "bindingVersion",r.version::int AS version,r.source_id AS "sourceId"
         FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id WHERE b.id=$1`,
      [original.bindingId])).rows[0]!;
    const currentTenantVersion = Number((await fixture.pool.query<{version:number}>(
      'SELECT version::int AS version FROM foundation.tenant WHERE id=$1',[setup.tenantId])).rows[0]?.version);
    const reverseInput: IsolationMigrationInput = {
      id: reverseId,
      tenantId: setup.tenantId,
      routeSnapshots: [{ ...original, sourceId: original.targetSourceId, targetSourceId: original.sourceId,
        bindingVersion: currentRoute.bindingVersion, version: currentRoute.version }],
      datasetIds: ['orders'],
      createdAt: new Date().toISOString(),
      targetIsolationMode: 'SHARED',
      expectedTenantVersion: currentTenantVersion,
    };
    const reverseProvider = createPgCopyProvider(target.pool,fixture.pool);
    const reverseServiceFactory = () => migrationService(fixture.pool, {
      provider: reverseProvider,
      datasetCatalog: { listDatasetIds: () => ['orders'] },
      clock: { now: () => new Date().toISOString() },
      leaseMs: 30_000,
    });
    const reverseService = await reverseServiceFactory();
    await reverseService.start(setup.actor,reverseInput,`reverse-${setup.suffix}`);
    await runEveryCheckpointAcrossWorkerRestart(setup,reverseId,
      ['FREEZE_WRITES','START_COPY','COPY_DATASET','VERIFY_DATASET','SWITCH_ROUTES',
        'START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE'],reverseServiceFactory);
    assert.deepEqual((await fixture.pool.query('SELECT id,payload FROM public.m11_rows WHERE tenant_id=$1 ORDER BY id',
      [setup.tenantId])).rows,[
      { id:'dedicated-only-write',payload:'created-after-first-switch' },
      { id:'same-primary-key',payload:'migrating-tenant' },
    ]);
    assert.deepEqual((await fixture.pool.query('SELECT isolation_mode,version FROM foundation.tenant WHERE id=$1',
      [setup.tenantId])).rows,[{ isolation_mode:'SHARED',version:3 }]);
    const sharedRoute = await resolveRoute(fixture.pool.query.bind(fixture.pool),
      { tenantId: setup.tenantId,moduleId:'orders',alias:'primary',expectedVersion:3 });
    assert.equal(sharedRoute.sourceId,original.sourceId);
    assert.equal(sharedRoute.version,3);
  } finally {
    await target.close();
  }
});

test('M11 resumes every durable forward checkpoint through a fresh PostgreSQL worker service', async () => {
  const setup = await setupMigration(['orders','invoices']);
  await setup.service.start(setup.actor,{...setup.input,targetIsolationMode:'DEDICATED',expectedTenantVersion:1},`restart-matrix-${setup.suffix}`);
  await runEveryCheckpointAcrossWorkerRestart(setup,setup.migrationId,
    ['FREEZE_WRITES','START_COPY','COPY_DATASET','COPY_DATASET','VERIFY_DATASET','VERIFY_DATASET',
      'SWITCH_ROUTES','START_TARGET_VERIFY','VERIFY_TARGET','UNFREEZE']);
  assert.deepEqual((await fixture.pool.query<{isolation_mode:string;version:number}>(
    'SELECT isolation_mode,version::int AS version FROM foundation.tenant WHERE id=$1',[setup.tenantId])).rows,
    [{ isolation_mode:'DEDICATED',version:2 }]);
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rowCount,0);
  assert.deepEqual((await fixture.pool.query<{ state:string;cursor:number }>(
    'SELECT state,cursor::int AS cursor FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows,
    [{ state:'COMPLETE',cursor:0 }]);
});

test('M11 rolls back every route and migration state when switch audit fails', async () => {
  const setup = await setupMigration();
  await addSecondRoute(setup);
  const lease = await advanceToAllFrozen(setup);
  const name = `fail_m11_switch_${setup.suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${name}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN IF NEW.action='ISOLATION_MIGRATION_SWITCHED' THEN RAISE EXCEPTION 'injected switch audit failure' USING ERRCODE='P0001'; END IF; RETURN NEW; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON foundation.audit FOR EACH ROW EXECUTE FUNCTION foundation.${name}()`);
  try {
    await assert.rejects(setup.service.runNext(setup.actor,setup.migrationId,lease), /injected switch audit failure/);
    const routes = await fixture.pool.query<{ source_id: string; version: number }>(
      'SELECT source_id,version FROM foundation.data_route WHERE id=ANY($1::text[]) ORDER BY source_id',
      [setup.input.routeSnapshots.map(snapshot => snapshot.routeId)]);
    assert.deepEqual(routes.rows,setup.input.routeSnapshots.map(snapshot => ({ source_id: snapshot.sourceId, version: 1 }))
      .sort((a,b) => a.source_id.localeCompare(b.source_id)));
    assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows,
      [{ state: 'ALL_FROZEN' }]);
    assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows,
      [{ mode: 'ALL_FROZEN' }]);
    assert.equal((await fixture.pool.query("SELECT 1 FROM foundation.audit WHERE aggregate_id=$1 AND action='ISOLATION_MIGRATION_SWITCHED'",
      [setup.migrationId])).rowCount,0);
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${name} ON foundation.audit`);
    await fixture.pool.query(`DROP FUNCTION foundation.${name}()`);
  }
});

test('M11 rolls back the first route when a later route update fails', async () => {
  const setup = await setupMigration();
  await addSecondRoute(setup);
  const lease = await advanceToAllFrozen(setup);
  const failingRoute = setup.input.routeSnapshots[1]!;
  const name = `fail_m11_route_${setup.suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${name}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN IF NEW.id='${failingRoute.routeId}' AND NEW.source_id='${failingRoute.targetSourceId}'
      THEN RAISE EXCEPTION 'injected later route failure' USING ERRCODE='P0001'; END IF; RETURN NEW; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON foundation.data_route FOR EACH ROW EXECUTE FUNCTION foundation.${name}()`);
  try {
    await assert.rejects(setup.service.runNext(setup.actor,setup.migrationId,lease), /injected later route failure/);
    const bindings = await fixture.pool.query<{ source_id: string; version: number }>(
      'SELECT source_id,version::int AS version FROM foundation.datasource_binding WHERE id=ANY($1::text[]) ORDER BY source_id',
      [setup.input.routeSnapshots.map(snapshot => snapshot.bindingId)]);
    assert.deepEqual(bindings.rows,setup.input.routeSnapshots.map(snapshot => ({ source_id: snapshot.sourceId, version: 1 }))
      .sort((a,b) => a.source_id.localeCompare(b.source_id)));
    const routes = await fixture.pool.query<{ source_id: string; version: number; binding_version: number }>(
      'SELECT source_id,version,binding_version::int AS binding_version FROM foundation.data_route WHERE id=ANY($1::text[]) ORDER BY source_id',
      [setup.input.routeSnapshots.map(snapshot => snapshot.routeId)]);
    assert.deepEqual(routes.rows,setup.input.routeSnapshots.map(snapshot => ({ source_id: snapshot.sourceId, version: 1, binding_version: 1 }))
      .sort((a,b) => a.source_id.localeCompare(b.source_id)));
    assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows,
      [{ state: 'ALL_FROZEN' }]);
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${name} ON foundation.data_route`);
    await fixture.pool.query(`DROP FUNCTION foundation.${name}()`);
  }
});

test('T40 connection loss and route-bound UNKNOWN WRITE stay fenced across migration until reconciliation', async t => {
  const setup = await setupMigration();
  const route = setup.input.routeSnapshots[0]!;
  let controlClient: PoolClient | undefined;
  let executions = 0;
  let resolution: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  const controlPool = new Pool({ ...fixture.pool.options, max: 1 });
  t.after(() => controlPool.end());
  controlPool.on('connect', client => { controlClient = client; });
  const permits = new PgBusinessPermitService(controlPool, { lockTimeoutMs: 1_000, effectAdapters: [{
    providerId: 't40-route-provider',
    async execute({ signal }) {
      executions++;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('provider observed permit control connection loss')), { once: true });
        setImmediate(() => controlClient!.emit('error', new Error('controlled permit control connection loss')));
      });
    },
    async resolve() { return resolution; },
  }] });
  const effect = await permits.runAuthorizedEffect(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'effect' }, 't40-route-provider');
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal(executions, 1);
  assert.deepEqual((await fixture.pool.query('SELECT state,route_version FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows,
    [{ state: 'UNKNOWN', route_version: null }], 'this external effect has tenant scope but no datasource route binding');

  let routeEffectId = '';
  await assert.rejects(permits.runAuthorizedOperation(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'write' }, 'WRITE', async permit => {
      routeEffectId = permit.effectId;
      throw new Error('route-bound write outcome requires reconciliation');
    }, { route: { moduleId: 'orders', alias: 'primary' } }), /route-bound write outcome requires reconciliation/);
  assert.deepEqual((await fixture.pool.query('SELECT state,route_version,route_id,route_source_id FROM foundation.security_effect WHERE id=$1',
    [routeEffectId])).rows,
    [{ state: 'UNKNOWN', route_version: route.version, route_id: route.routeId, route_source_id: route.sourceId }]);

  const migrationInput: IsolationMigrationInput = { ...setup.input, targetIsolationMode: 'DEDICATED', expectedTenantVersion: 1 };
  await setup.service.start(setup.actor, migrationInput, `t40-switch-${setup.suffix}`);
  const claim = await setup.service.claim(setup.actor, setup.migrationId, `t40-worker-${setup.suffix}`);
  assert.equal(claim.status, 'CLAIMED');
  if (claim.status !== 'CLAIMED') assert.fail('expected migration lease');
  const lease = claim.lease;
  for (const step of ['FREEZE_WRITES', 'START_COPY', 'COPY_DATASET', 'VERIFY_DATASET'] as const) {
    assert.deepEqual(await setup.service.runNext(setup.actor, setup.migrationId, lease), { status: 'STEP_COMPLETED', step });
  }

  const confirmedCleanup = {
    async lookup() { return { status: 'NOT_FOUND' as const }; },
    async execute() { return { status: 'CONFIRMED' as const, receiptReference: 't40-cleanup-receipt' }; },
  };
  const purgeProviders: TenantPurgeProviders = {
    moduleHooks: confirmedCleanup, dataCleanup: confirmedCleanup, secretCleanup: confirmedCleanup,
    dataProviderId: 't40-data', secretProviderId: 't40-secrets',
  };
  const lifecycle = new PgTenantLifecycleService(fixture.pool, {
    retention: { async getRetentionMs() { return 0; } }, providers: purgeProviders, clock: { now: () => new Date().toISOString() },
  });
  await assert.rejects(lifecycle.deactivate(setup.actor, setup.tenantId, 1), { code: 'TENANT_FROZEN' });
  assert.deepEqual((await fixture.pool.query('SELECT local_state,version FROM foundation.tenant WHERE id=$1', [setup.tenantId])).rows,
    [{ local_state: 'ACTIVE', version: 1 }], 'lifecycle mutation must not make a frozen migration stale');

  await assert.rejects(setup.service.runNext(setup.actor,setup.migrationId,lease), { code: 'CONFLICT' });
  assert.deepEqual((await fixture.pool.query('SELECT source_id,version FROM foundation.data_route WHERE id=$1', [route.routeId])).rows,
    [{ source_id: route.sourceId, version: route.version }], 'unresolved route-bound WRITE must prevent route publication');
  assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1', [setup.migrationId])).rows,
    [{ state: 'ALL_FROZEN' }]);
  assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1', [setup.tenantId])).rows,
    [{ mode: 'ALL_FROZEN' }]);

  resolution = 'SUCCEEDED';
  assert.equal((await permits.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1, 'reconciliation must not replay the external effect');
  // A route-bound database WRITE has no provider lookup adapter; this fixture models operator confirmation.
  assert.equal((await fixture.pool.query("UPDATE foundation.security_effect SET state='SUCCEEDED' WHERE id=$1 AND state='UNKNOWN'", [routeEffectId])).rowCount, 1);
  assert.deepEqual(await setup.service.runNext(setup.actor, setup.migrationId, lease), { status: 'STEP_COMPLETED', step: 'SWITCH_ROUTES' });
  assert.deepEqual((await fixture.pool.query('SELECT source_id,version,binding_version::int AS binding_version FROM foundation.data_route WHERE id=$1',
    [route.routeId])).rows,
    [{ source_id: route.targetSourceId, version: 2, binding_version: 2 }]);
  assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1', [setup.migrationId])).rows,
    [{ state: 'SWITCHED' }]);
  for (const step of ['START_TARGET_VERIFY', 'VERIFY_TARGET', 'UNFREEZE'] as const) {
    assert.deepEqual(await setup.service.runNext(setup.actor, setup.migrationId, lease), { status: 'STEP_COMPLETED', step });
  }
  const deactivated = await lifecycle.deactivate(setup.actor, setup.tenantId, 2);
  assert.equal(deactivated.localState, 'INACTIVE');
  assert.equal(deactivated.version, 3);
});

test('M11 keeps every route frozen when a binding version changes after the migration snapshot', async () => {
  const setup = await setupMigration();
  await addSecondRoute(setup);
  const lease = await advanceToAllFrozen(setup);
  const snapshot = setup.input.routeSnapshots[1]!;
  await fixture.pool.query('UPDATE foundation.datasource_binding SET version=version+1 WHERE id=$1',[snapshot.bindingId]);

  await assert.rejects(setup.service.runNext(setup.actor,setup.migrationId,lease), { code: 'VERSION_CONFLICT' });
  const routes = await fixture.pool.query<{ source_id: string; version: number }>(
    'SELECT source_id,version FROM foundation.data_route WHERE id=ANY($1::text[]) ORDER BY source_id',
    [setup.input.routeSnapshots.map(route => route.routeId)]);
  assert.deepEqual(routes.rows,setup.input.routeSnapshots.map(route => ({ source_id: route.sourceId, version: 1 }))
    .sort((a,b) => a.source_id.localeCompare(b.source_id)));
  assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',[setup.migrationId])).rows,
    [{ state: 'ALL_FROZEN' }]);
  assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows,
    [{ mode: 'ALL_FROZEN' }]);
});

test('M11 start is idempotent and claim fences expired attempts using PostgreSQL time', async () => {
  const setup = await setupMigration();
  const requestId = `migration-request-${setup.suffix}`;
  const first = await setup.service.start(setup.actor, setup.input, 'request-key',requestId);
  const replay = await setup.service.start(setup.actor, setup.input, 'request-key');
  assert.equal(replay.id, first.id);
  assert.equal((await setup.service.start(setup.actor,{ ...setup.input,id:randomUUID() },'request-key')).id,first.id,
    'a server-generated migration id must not make an identical idempotent request conflict');
  assert.deepEqual((await fixture.pool.query<{request_id:string}>(
    "SELECT request_id FROM foundation.audit WHERE aggregate_id=$1 AND action='ISOLATION_MIGRATION_REQUESTED'",[first.id])).rows,
    [{request_id:requestId}]);
  assert.deepEqual(await new PgTenantJobQueryService(fixture.pool).get(setup.actor,first.id),{
    id:first.id,state:'PENDING',version:1,requestId,attempt:0,step:'REQUESTED',type:'ISOLATION_MIGRATION',tenantId:setup.tenantId,
  });
  assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.outbox WHERE aggregate_id=$1', [first.id])).rowCount, 1);
  await assert.rejects(setup.service.start(setup.actor, { ...setup.input,
    routeSnapshots: setup.input.routeSnapshots.map(route => ({ ...route, targetSourceId: `other-target-${setup.suffix}` })) }, 'request-key'),
    { code: 'IDEMPOTENCY_CONFLICT' });

  const [winner, competitor] = await Promise.all([
    setup.service.claim(setup.actor, setup.migrationId, 'worker-a'),
    setup.service.claim(setup.actor, setup.migrationId, 'worker-b'),
  ]);
  const claimed = winner.status === 'CLAIMED' ? winner : competitor.status === 'CLAIMED' ? competitor : undefined;
  const busy = winner.status === 'BUSY' ? winner : competitor.status === 'BUSY' ? competitor : undefined;
  assert.ok(claimed);
  assert.ok(busy);
  await fixture.pool.query('UPDATE foundation.isolation_migration SET lease_until=clock_timestamp()-interval \'1 millisecond\' WHERE id=$1', [setup.migrationId]);
  const takeover = await setup.service.claim(setup.actor, setup.migrationId, 'worker-c');
  assert.equal(takeover.status, 'CLAIMED');
  if (takeover.status !== 'CLAIMED') assert.fail('expected takeover');
  assert.equal(takeover.lease.attempt, claimed.lease.attempt + 1);
  await assert.rejects(setup.service.runNext(setup.actor, setup.migrationId, claimed.lease), { code: 'LEASE_LOST' });
});

test('M11 hashes semantically identical idempotency payloads independent of nested key order', async () => {
  const setup = await setupMigration();
  const repository = new PgIsolationMigrationRepository(fixture.pool,new PgSecurityBarrier(fixture.pool));
  const first = await repository.start(setup.actor,setup.input,'canonical-payload-key',undefined,{
    tenantId:setup.tenantId,
    request:{ isolationMode:'DEDICATED',expectedVersion:1 },
  });
  const replay = await repository.start(setup.actor,{ ...setup.input,id:randomUUID() },'canonical-payload-key',undefined,{
    request:{ expectedVersion:1,isolationMode:'DEDICATED' },
    tenantId:setup.tenantId,
  });
  assert.equal(replay.id,first.id);
});

test('M15 POST isolation migrations creates a durable job from a DB-derived complete route snapshot', async () => {
  let resolvedRequestedSourceId: string | undefined;
  const resolver: NonNullable<MigrationServiceOptions['targetSourceResolver']> = {
    async resolveTargetSourceIds({routes,requestedSourceId}) {
      assert.ok(requestedSourceId);
      resolvedRequestedSourceId = requestedSourceId;
      return Object.fromEntries(routes.map(route => [route.routeId,requestedSourceId]));
    },
  };
  const setup = await setupMigration(['orders'],{},{},undefined,'VERIFIED','CONFIRMED','VERIFIED',resolver);
  const requestId = `migration-api-${setup.suffix}`;
  const handlers = createTenantIsolationMigrationApiHandlers(setup.service as unknown as PgIsolationMigrationService);
  const response = await handlers.post_api_v1_tenants_tenantId_isolation_migrations({
    operationId:'post_api_v1_tenants_tenantId_isolation_migrations',actor:setup.actor,requestId,
    path:{tenantId:setup.tenantId},query:{},headers:{'Idempotency-Key':`api-${setup.suffix}`},
    body:{isolationMode:'DEDICATED',expectedVersion:1,sourceId:`source-new-${setup.suffix}`},
  });
  assert.equal(response.status,202);
  const body = response.body as Record<string,unknown>;
  assert.equal(resolvedRequestedSourceId,`source-new-${setup.suffix}`);
  assert.equal(typeof body.id,'string');
  assert.deepEqual(body,{ id:body.id,state:'PENDING',version:1,requestId,attempt:0,
    step:'REQUESTED',type:'ISOLATION_MIGRATION',tenantId:setup.tenantId });
  const claim = await setup.service.claim(setup.actor,body.id as string,`api-worker-${setup.suffix}`);
  assert.equal(claim.status,'CLAIMED');
  if (claim.status !== 'CLAIMED') assert.fail('expected API migration lease');
  assert.deepEqual(await setup.service.runNext(setup.actor,body.id as string,claim.lease),
    {status:'STEP_COMPLETED',step:'FREEZE_WRITES'});
  assert.deepEqual(await setup.service.runNext(setup.actor,body.id as string,claim.lease),
    {status:'STEP_COMPLETED',step:'START_COPY'});
  await fixture.pool.query('UPDATE foundation.tenant SET version=version+1 WHERE id=$1',[setup.tenantId]);
  const replay = await handlers.post_api_v1_tenants_tenantId_isolation_migrations({
    operationId:'post_api_v1_tenants_tenantId_isolation_migrations',actor:setup.actor,requestId:`retry-${requestId}`,
    path:{tenantId:setup.tenantId},query:{},headers:{'Idempotency-Key':`api-${setup.suffix}`},
    body:{isolationMode:'DEDICATED',expectedVersion:1,sourceId:`source-new-${setup.suffix}`},
  });
  assert.deepEqual(replay.body,response.body,'idempotent replay returns the originally accepted requestId and durable job ID');
  assert.deepEqual(await new PgTenantJobQueryService(fixture.pool).get(setup.actor,body.id as string),{
    id:body.id,state:'RUNNING',version:3,requestId,attempt:1,step:'COPYING',type:'ISOLATION_MIGRATION',tenantId:setup.tenantId,
  },'the job endpoint, not the immutable 202 acceptance receipt, returns current worker progress');
  assert.deepEqual((await fixture.pool.query<{route_snapshots:unknown;request_id:string}>(
    'SELECT route_snapshots,request_id FROM foundation.isolation_migration WHERE id=$1',[body.id])).rows,
    [{ route_snapshots:setup.input.routeSnapshots.map(route => ({...route})),request_id:requestId }]);
});

test('M19 GET isolation migrations returns a tenant-scoped keyset page and requires tenant read permission', async () => {
  const setup = await setupMigration();
  const migrationIds: string[] = [];
  const createdAt = Date.now() + 60_000;
  for (const index of [0,1,2]) {
    const id = `listed-migration-${index}-${setup.suffix}`;
    migrationIds.push(id);
    await setup.service.start(setup.actor,{ ...setup.input,id,createdAt:new Date(createdAt + index * 1_000).toISOString() },
      `list-${index}-${setup.suffix}`,`list-request-${index}-${setup.suffix}`);
    if (index < 2) {
      // 该用例只需多个终态记录测试分页；按DB允许的迁移状态路径推进，避免非法捷径。
      for (const state of ['WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED',
        'VERIFYING_TARGET','UNFREEZING','COMPLETE']) {
        await fixture.pool.query(
          'UPDATE foundation.isolation_migration SET state=$2,version=version+1 WHERE id=$1',[id,state]);
      }
    }
  }

  const handlers = createTenantIsolationMigrationApiHandlers(setup.service as unknown as PgIsolationMigrationService);
  const list = (handlers as unknown as Record<string,(invocation:unknown)=>Promise<{status:number;body:unknown}>>)
    .get_api_v1_tenants_tenantId_isolation_migrations;
  assert.equal(typeof list,'function','canonical GET handler must be registered beside the POST command');
  const invoke = async (query:Record<string,unknown> = {}) => list!({
    operationId:'get_api_v1_tenants_tenantId_isolation_migrations',actor:setup.actor,requestId:`list-read-${setup.suffix}`,
    path:{tenantId:setup.tenantId},query,headers:{},
  });

  const first = await invoke({limit:1});
  assert.equal(first.status,200);
  const firstPage = first.body as {items:readonly Record<string,unknown>[];nextCursor:string|null};
  assert.equal(firstPage.items.length,1);
  assert.equal(firstPage.items[0]?.id,migrationIds[2]);
  assert.equal(typeof firstPage.nextCursor,'string');

  const second = await invoke({limit:1,cursor:firstPage.nextCursor!});
  const secondPage = second.body as {items:readonly Record<string,unknown>[];nextCursor:string|null};
  assert.equal(secondPage.items.length,1);
  assert.equal(secondPage.items[0]?.id,migrationIds[1]);
  assert.notEqual(secondPage.items[0]?.id,firstPage.items[0]?.id);

  const third = await invoke({limit:1,cursor:secondPage.nextCursor!});
  const thirdPage = third.body as {items:readonly Record<string,unknown>[];nextCursor:string|null};
  assert.equal(thirdPage.items[0]?.id,migrationIds[0]);
  assert.equal(thirdPage.nextCursor,null);
  assert.deepEqual([...firstPage.items,...secondPage.items,...thirdPage.items].map(item => item.tenantId),
    [setup.tenantId,setup.tenantId,setup.tenantId]);
  await assert.rejects(invoke({limit:101}),{code:'INVALID_INPUT'});
  const foreignCursor = Buffer.from(JSON.stringify({version:1,tenantId:'another-tenant',
    createdAt:new Date(createdAt).toISOString(),id:'another-migration'}),'utf8').toString('base64url');
  await assert.rejects(invoke({cursor:foreignCursor}),{code:'INVALID_INPUT'});

  await fixture.pool.query('DELETE FROM foundation.administrator WHERE subject_id=$1',[setup.actor.subjectId]);
  await assert.rejects(invoke(),{code:'FORBIDDEN'});
});

test('M15 rejects a requested target source when the host resolver is not configured', async () => {
  const setup = await setupMigration();
  const handlers = createTenantIsolationMigrationApiHandlers(setup.service as unknown as PgIsolationMigrationService);
  await assert.rejects(handlers.post_api_v1_tenants_tenantId_isolation_migrations({
    operationId:'post_api_v1_tenants_tenantId_isolation_migrations',actor:setup.actor,requestId:`unresolved-${setup.suffix}`,
    path:{tenantId:setup.tenantId},query:{},headers:{'Idempotency-Key':`unresolved-${setup.suffix}`},
    body:{isolationMode:'DEDICATED',expectedVersion:1,sourceId:`source-new-${setup.suffix}`},
  }),{code:'INVALID_INPUT'});
});

test('M15 resolves an omitted sourceId through the registered per-route host resolver', async () => {
  const resolver: NonNullable<MigrationServiceOptions['targetSourceResolver']> = {
    async resolveTargetSourceIds({tenantId,isolationMode,routes}) {
      assert.equal(isolationMode,'DEDICATED');
      const suffix = tenantId.slice('isolation-tenant-'.length);
      return Object.fromEntries(routes.map(route => [route.routeId,`source-new-${suffix}`]));
    },
  };
  const setup = await setupMigration(['orders'],{},{},undefined,'VERIFIED','CONFIRMED','VERIFIED',resolver);
  const handlers = createTenantIsolationMigrationApiHandlers(setup.service as unknown as PgIsolationMigrationService);
  const response = await handlers.post_api_v1_tenants_tenantId_isolation_migrations({
    operationId:'post_api_v1_tenants_tenantId_isolation_migrations',actor:setup.actor,requestId:`resolver-${setup.suffix}`,
    path:{tenantId:setup.tenantId},query:{},headers:{'Idempotency-Key':`resolver-${setup.suffix}`},
    body:{isolationMode:'DEDICATED',expectedVersion:1},
  });
  assert.equal(response.status,202);
  const job = response.body as {id:string;requestId:string};
  const persisted = await fixture.pool.query<{route_snapshots:readonly {targetSourceId:string}[];request_id:string}>(
    'SELECT route_snapshots,request_id FROM foundation.isolation_migration WHERE id=$1',[job.id]);
  assert.equal(persisted.rows[0]?.route_snapshots[0]?.targetSourceId,`source-new-${setup.suffix}`);
  assert.equal(persisted.rows[0]?.request_id,job.requestId);
});

test('WRITE_FROZEN allows READ permits and blocks WRITE and EFFECT before callbacks', async () => {
  const setup = await setupMigration();
  await setup.service.start(setup.actor, setup.input, 'freeze-key');
  const claimed = await setup.service.claim(setup.actor, setup.migrationId, 'freeze-worker');
  assert.equal(claimed.status, 'CLAIMED');
  if (claimed.status !== 'CLAIMED') assert.fail('expected lease');
  assert.deepEqual(await setup.service.runNext(setup.actor, setup.migrationId, claimed.lease),
    { status: 'STEP_COMPLETED', step: 'FREEZE_WRITES' });
  assert.deepEqual((await fixture.pool.query('SELECT mode,migration_id FROM foundation.security_freeze WHERE tenant_id=$1',
    [setup.tenantId])).rows[0], { mode: 'WRITE_FROZEN', migration_id: setup.migrationId });

  let providerCalls = 0;
  const permits = new PgBusinessPermitService(fixture.pool, { effectAdapters: [{ providerId: 'provider',
    async execute() { providerCalls++; return { receiptReference: 'receipt' }; }, async resolve() { return 'UNKNOWN'; } }] });
  assert.equal(await permits.runAuthorizedOperation(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'read' }, 'READ', async () => 'read-ok'), 'read-ok');
  let writeCallback = false;
  await assert.rejects(permits.runAuthorizedOperation(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'write' }, 'WRITE', async () => { writeCallback = true; }),
  { code: 'TENANT_FROZEN' });
  assert.equal(writeCallback, false);
  await assert.rejects(permits.runAuthorizedEffect(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'effect' }, 'provider'), { code: 'TENANT_FROZEN' });
  assert.equal(providerCalls, 0);
});

test('T45 keeps COPY reads available before a durable intent, then preserves both barriers after exclusive lock timeout', async () => {
  const setup = await setupMigration(['orders']);
  await setup.service.start(setup.actor, setup.input, `t45-copy-intent-${setup.suffix}`);
  const claim = await setup.service.claim(setup.actor, setup.migrationId, `t45-copy-worker-${setup.suffix}`);
  assert.equal(claim.status, 'CLAIMED');
  if (claim.status !== 'CLAIMED') assert.fail('expected migration lease');
  const lease = claim.lease;
  assert.deepEqual(await setup.service.runNext(setup.actor, setup.migrationId, lease),
    { status: 'STEP_COMPLETED', step: 'FREEZE_WRITES' });
  assert.deepEqual(await setup.service.runNext(setup.actor, setup.migrationId, lease),
    { status: 'STEP_COMPLETED', step: 'START_COPY' });
  assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',
    [setup.migrationId])).rows, [{ state: 'COPYING' }]);
  assert.deepEqual((await fixture.pool.query('SELECT mode,migration_id FROM foundation.security_freeze WHERE tenant_id=$1',
    [setup.tenantId])).rows, [{ mode: 'WRITE_FROZEN', migration_id: setup.migrationId }]);
  assert.deepEqual((await fixture.pool.query('SELECT source_id FROM foundation.data_route WHERE binding_id=$1',
    [setup.input.routeSnapshots[0]!.bindingId])).rows, [{ source_id: setup.input.routeSnapshots[0]!.sourceId }]);

  let externalEffects = 0;
  const permits = new PgBusinessPermitService(fixture.pool, { effectAdapters: [{ providerId: 't45-provider',
    async execute() { externalEffects++; return { receiptReference: 't45-receipt' }; },
    async resolve() { return 'UNKNOWN'; },
  }] });
  assert.equal(await permits.runAuthorizedOperation(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'read' }, 'READ', async () => 'copy-read-ok'), 'copy-read-ok');
  let writeCallback = false;
  await assert.rejects(permits.runAuthorizedOperation(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'write' }, 'WRITE', async () => { writeCallback = true; }),
  { code: 'TENANT_FROZEN' });
  assert.equal(writeCallback, false);
  await assert.rejects(permits.runAuthorizedEffect(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'effect' }, 't45-provider'), { code: 'TENANT_FROZEN' });
  assert.equal(externalEffects, 0);

  const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 25 });
  const heldRead = await barrier.acquire(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'read' }, 'READ', async () => ({
      ancestorIds: [setup.tenantId], grantIds: [], treeVersion: 1, routeVersion: 1,
      routeId: setup.input.routeSnapshots[0]!.routeId,
      routeSourceId: setup.input.routeSnapshots[0]!.sourceId,
    }));
  const ticket = await barrier.prepare(setup.actor,
    { kind: 'TENANT', targetId: setup.tenantId, expectedVersion: 1 }, async () => {});
  assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [ticket.id])).rows,
    [{ state: 'PENDING' }]);
  assert.equal(await barrier.finish(setup.actor, ticket.id, async () => {}, async () => {}), 'PENDING',
    'exclusive lock timeout leaves the intent pending instead of reporting mutation success');
  await heldRead.complete();
  await heldRead.release();

  assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.security_intent WHERE id=$1', [ticket.id])).rows,
    [{ state: 'PENDING' }]);
  assert.deepEqual((await fixture.pool.query('SELECT state FROM foundation.isolation_migration WHERE id=$1',
    [setup.migrationId])).rows, [{ state: 'COPYING' }]);
  assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',
    [setup.tenantId])).rows, [{ mode: 'WRITE_FROZEN' }]);
  for (const kind of ['READ', 'WRITE'] as const) await assert.rejects(permits.runAuthorizedOperation(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: kind === 'READ' ? 'read' : 'write' }, kind,
    async () => assert.fail('pending intent must prevent business callback')), { code: 'SECURITY_PENDING' });
  await assert.rejects(permits.runAuthorizedEffect(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'effect' }, 't45-provider'), { code: 'SECURITY_PENDING' });
  assert.equal(externalEffects, 0);
  assert.deepEqual(setup.providerCalls(), { copy: 0, lookup: 0 });
});

test('M11 waits for an old READ permit before persisting ALL_FROZEN, then rejects new READ permits', async () => {
  const setup = await setupMigration();
  await setup.service.start(setup.actor,setup.input,'drain-read-key');
  const claim = await setup.service.claim(setup.actor,setup.migrationId,'drain-read-worker');
  assert.equal(claim.status,'CLAIMED');
  if (claim.status !== 'CLAIMED') assert.fail('expected lease');
  const lease = claim.lease;
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease), { status: 'STEP_COMPLETED', step: 'FREEZE_WRITES' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease), { status: 'STEP_COMPLETED', step: 'START_COPY' });
  assert.deepEqual(await setup.service.runNext(setup.actor,setup.migrationId,lease), { status: 'STEP_COMPLETED', step: 'COPY_DATASET' });

  const permits = new PgBusinessPermitService(fixture.pool);
  let notifyStarted!: () => void;
  let releasePermit!: () => void;
  const started = new Promise<void>(resolve => { notifyStarted = resolve; });
  const release = new Promise<void>(resolve => { releasePermit = resolve; });
  const oldRead = permits.runAuthorizedOperation(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'read' }, 'READ', async () => {
      notifyStarted();
      await release;
      return 'old-read-finished';
    });
  await started;
  const verifying = setup.service.runNext(setup.actor,setup.migrationId,lease);
  try {
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      const result = await fixture.pool.query<{ waiting: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM pg_locks WHERE locktype='advisory'
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND mode='ExclusiveLock' AND NOT granted) AS waiting`);
      waiting = result.rows[0]?.waiting === true;
      if (!waiting) await new Promise(resolve => setTimeout(resolve,10));
    }
    assert.ok(waiting,'ALL_FROZEN transition must wait for the old READ permit');
    assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows,
      [{ mode: 'WRITE_FROZEN' }]);
  } finally {
    releasePermit();
  }
  assert.equal(await oldRead,'old-read-finished');
  assert.deepEqual(await verifying,{ status: 'STEP_COMPLETED', step: 'VERIFY_DATASET' });
  assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows,
    [{ mode: 'ALL_FROZEN' }]);
  let newReadCallback = false;
  await assert.rejects(permits.runAuthorizedOperation(setup.actor,
    { targetTenantId: setup.tenantId, resource: 'orders', action: 'read' }, 'READ', async () => { newReadCallback = true; }),
  { code: 'TENANT_FROZEN' });
  assert.equal(newReadCallback,false);
});

test('M11 waits for in-flight old WRITE and EFFECT permits before persisting WRITE_FROZEN', async () => {
  for (const kind of ['WRITE','EFFECT'] as const) {
    const setup = await setupMigration();
    await setup.service.start(setup.actor,setup.input,`drain-${kind.toLowerCase()}-${setup.suffix}`);
    const claim = await setup.service.claim(setup.actor,setup.migrationId,`drain-${kind.toLowerCase()}-worker-${setup.suffix}`);
    assert.equal(claim.status,'CLAIMED');
    if (claim.status !== 'CLAIMED') assert.fail('expected lease');
    let notifyStarted!: () => void;
    let releasePermit!: () => void;
    const started = new Promise<void>(resolve => { notifyStarted = resolve; });
    const release = new Promise<void>(resolve => { releasePermit = resolve; });
    const permits = new PgBusinessPermitService(fixture.pool,{ effectAdapters: [{ providerId: 'drain-effect',
      async execute() { notifyStarted(); await release; return { receiptReference: 'drain-effect-receipt' }; },
      async resolve() { return 'UNKNOWN'; },
    }] });
    const pending = kind === 'WRITE'
      ? permits.runAuthorizedOperation(setup.actor,{ targetTenantId: setup.tenantId, resource: 'orders', action: 'write' },'WRITE',async () => {
        notifyStarted(); await release; return 'write-finished';
      })
      : permits.runAuthorizedEffect(setup.actor,{ targetTenantId: setup.tenantId, resource: 'orders', action: 'effect' },'drain-effect');
    await started;
    const freezing = setup.service.runNext(setup.actor,setup.migrationId,claim.lease);
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        const result = await fixture.pool.query<{ waiting: boolean }>(`SELECT EXISTS(
          SELECT 1 FROM pg_locks WHERE locktype='advisory'
            AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
            AND mode='ExclusiveLock' AND NOT granted) AS waiting`);
        waiting = result.rows[0]?.waiting === true;
        if (!waiting) await new Promise(resolve => setTimeout(resolve,10));
      }
      assert.ok(waiting,`freeze must wait for the old ${kind} permit`);
      assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rowCount,0);
    } finally {
      releasePermit();
    }
    await pending;
    assert.deepEqual(await freezing,{ status: 'STEP_COMPLETED', step: 'FREEZE_WRITES' });
    assert.deepEqual((await fixture.pool.query('SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1',[setup.tenantId])).rows,
      [{ mode: 'WRITE_FROZEN' }]);
  }
});

test('an unauthorized subject cannot claim and a failed freeze transaction leaves no partial state', async () => {
  const setup = await setupMigration();
  await setup.service.start(setup.actor, setup.input, 'atomic-freeze-key');
  const otherSubject = `isolation-outsider-${setup.suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(otherSubject);
  const credential = await identity.issueSession(otherSubject, 60_000);
  const outsider = await new TenantContextFactory(identity, { async assertCanSelect() {} }).create(credential, setup.tenantId);
  await assert.rejects(setup.service.claim(outsider, setup.migrationId, 'outsider-worker'), { code: 'FORBIDDEN' });

  const name = `fail_freeze_${setup.suffix}`;
  await fixture.pool.query(`CREATE FUNCTION foundation.${name}() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN RAISE EXCEPTION 'injected freeze failure' USING ERRCODE='P0001'; END $body$`);
  await fixture.pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON foundation.security_freeze FOR EACH ROW
    EXECUTE FUNCTION foundation.${name}()`);
  try {
    const claimed = await setup.service.claim(setup.actor, setup.migrationId, 'atomic-worker');
    assert.equal(claimed.status, 'CLAIMED');
    if (claimed.status !== 'CLAIMED') assert.fail('expected lease');
    await assert.rejects(setup.service.runNext(setup.actor, setup.migrationId, claimed.lease), /injected freeze failure/);
    assert.deepEqual((await fixture.pool.query('SELECT state,cursor,version::int AS version FROM foundation.isolation_migration WHERE id=$1',
      [setup.migrationId])).rows[0], { state: 'REQUESTED', cursor: 0, version: 1 });
    assert.equal((await fixture.pool.query('SELECT 1 FROM foundation.security_freeze WHERE tenant_id=$1',
      [setup.tenantId])).rowCount, 0);
  } finally {
    await fixture.pool.query(`DROP TRIGGER ${name} ON foundation.security_freeze`);
    await fixture.pool.query(`DROP FUNCTION foundation.${name}()`);
  }
});
