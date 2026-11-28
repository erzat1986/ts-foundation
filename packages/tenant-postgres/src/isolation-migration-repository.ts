import { createHash, randomUUID } from 'node:crypto';
import type { IsolationMigration, IsolationMigrationInput, IsolationMigrationRouteSnapshot, TenantContext } from '@ts-foundation/tenant-core';
import { advanceIsolationMigration, createIsolationMigration, isValidIsolationMigrationSnapshot, TenantError } from '@ts-foundation/tenant-core';
import { assertTrustedContext } from '@ts-foundation/tenant-runtime-node';
import type { Pool, QueryResultRow } from 'pg';
import type { IsolationMigrationLease, IsolationMigrationRepository } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from './tenant-repository.js';
import type { PgSecurityBarrier } from './security-barrier.js';
import { insertValidatedOutbox } from './outbox-event-writer.js';
import { PgManagementPolicy } from './management-policy.js';
import { mapMigrationJobState } from './job-query-service.js';
import type { TenantJobResult } from './job-query-service.js';

interface MigrationListRow extends QueryResultRow {
  id: string; tenant_id: string; state: string; attempt: number | string; version: number | string;
  request_id: string; created_at_cursor: string;
}
interface MigrationListCursor { readonly version: 1; readonly tenantId: string; readonly createdAt: string; readonly id: string; }
export interface IsolationMigrationHistoryPage {
  readonly items: readonly TenantJobResult[];
  readonly nextCursor: string | null;
}

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

interface MigrationRow extends QueryResultRow {
  id: string; tenant_id: string; state: IsolationMigration['state']; resume_state: IsolationMigration['resumeState'];
  request_id: string;
  cursor: number; version: string | number; route_snapshots: IsolationMigration['routeSnapshots'] | string;
  dataset_ids: readonly string[] | string; created_at: Date | string; updated_at: Date | string;
  source_isolation_mode: 'SHARED' | 'DEDICATED' | null; target_isolation_mode: 'SHARED' | 'DEDICATED' | null;
  expected_tenant_version: number | string | null;
}
interface Queryable { query: TransactionQuery; }

/** 固定 SQL 的 PostgreSQL 持久层；租户身份、授权、lease 与变更在同一事务中核验。 */
export class PgIsolationMigrationRepository implements IsolationMigrationRepository {
  constructor(private readonly pool: Pool, private readonly barrier: PgSecurityBarrier) {}

  async listForTenant(actor: TenantContext, tenantId: string, limit = DEFAULT_LIST_LIMIT, cursorValue?: string): Promise<IsolationMigrationHistoryPage> {
    assertTrustedContext(actor);
    if (!validText(tenantId,128) || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT
      || cursorValue !== undefined && (typeof cursorValue !== 'string' || cursorValue.length > 1_024)) {
      throw new TenantError('INVALID_INPUT');
    }
    const cursor = cursorValue ? decodeListCursor(cursorValue,tenantId) : null;
    return this.transaction(async client => {
      await new PgManagementPolicy((sql,values) => client.query(sql,values)).checkManagement(actor,tenantId,'tenant:read');
      const result = await client.query<MigrationListRow>(`SELECT id,tenant_id,state,attempt,version,request_id,
          created_at::text AS created_at_cursor
        FROM foundation.isolation_migration
        WHERE tenant_id=$1 AND ($2::timestamptz IS NULL OR (created_at,id)<($2::timestamptz,$3::text))
        ORDER BY created_at DESC,id DESC LIMIT $4`,
      [tenantId,cursor?.createdAt ?? null,cursor?.id ?? null,limit+1]);
      const hasMore = result.rows.length > limit;
      const rows = result.rows.slice(0,limit);
      const items = rows.map(row => Object.freeze({ id:row.id,state:mapMigrationJobState(row.state),
        version:positiveInteger(row.version),requestId:requireRequestId(row.request_id),attempt:nonnegativeInteger(row.attempt),
        step:row.state,type:'ISOLATION_MIGRATION',tenantId:row.tenant_id }));
      const last = rows.at(-1);
      return Object.freeze({ items:Object.freeze(items),
        nextCursor:hasMore && last ? encodeListCursor({version:1,tenantId,createdAt:last.created_at_cursor,id:last.id}) : null });
    });
  }

  async loadCurrentRouteSources(actor: TenantContext, tenantId: string, expectedTenantVersion: number): Promise<
    readonly Omit<IsolationMigrationRouteSnapshot,'targetSourceId'>[]> {
    assertTrustedContext(actor);
    if (!validText(tenantId,128) || !Number.isSafeInteger(expectedTenantVersion) || expectedTenantVersion < 1) throw new TenantError('INVALID_INPUT');
    return this.barrier.withExclusiveTransaction(async transactionQuery => {
      const client: Queryable = { query:transactionQuery };
      await this.authorize(client,actor,tenantId);
      const tenant = await client.query<{version:number|string;local_state:string;provisioning_state:string}>(
        'SELECT version,local_state,provisioning_state FROM foundation.tenant WHERE id=$1 FOR UPDATE',[tenantId]);
      if (!tenant.rows[0] || Number(tenant.rows[0].version) !== expectedTenantVersion) throw new TenantError('VERSION_CONFLICT');
      if (tenant.rows[0].local_state !== 'ACTIVE' || tenant.rows[0].provisioning_state !== 'READY') throw new TenantError('CONFLICT');
      const inconsistent = await client.query(`SELECT 1 FROM foundation.datasource_binding b
        LEFT JOIN foundation.data_route r ON r.binding_id=b.id
        LEFT JOIN foundation.registry_node source ON source.category='DATASOURCE' AND source.id=r.source_id
        WHERE b.tenant_id=$1 AND b.state='ACTIVE'
          AND (r.id IS NULL OR r.binding_version<>b.version OR source.id IS NULL
            OR source.node_type IS DISTINCT FROM 'SOURCE' OR source.state IS DISTINCT FROM 'ACTIVE'
            OR source.secret_configured IS DISTINCT FROM true)
        LIMIT 1`,[tenantId]);
      if (inconsistent.rowCount !== 0) throw new TenantError('VERSION_CONFLICT');
      const routes = await client.query<Omit<IsolationMigrationRouteSnapshot,'targetSourceId'>>(`
        SELECT b.id AS "bindingId",r.id AS "routeId",b.tenant_id AS "tenantId",b.module_id AS "moduleId",b.alias,
          r.source_id AS "sourceId",b.version::int AS "bindingVersion",r.version
        FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id AND r.binding_version=b.version
        JOIN foundation.registry_node source ON source.category='DATASOURCE' AND source.id=r.source_id
          AND source.node_type='SOURCE' AND source.state='ACTIVE' AND source.secret_configured
        WHERE b.tenant_id=$1 AND b.state='ACTIVE' ORDER BY b.id`,[tenantId]);
      if (!routes.rows.length) throw new TenantError('INVALID_INPUT');
      return Object.freeze(routes.rows.map(route => Object.freeze(route)));
    });
  }

  async findExistingStart(actor: TenantContext, tenantId: string, idempotencyKey: string, requestPayload: object): Promise<
    { id: string; requestId: string } | undefined> {
    assertTrustedContext(actor);
    if (!validText(tenantId,128) || !validText(idempotencyKey,200) || !requestPayload || typeof requestPayload !== 'object') {
      throw new TenantError('INVALID_INPUT');
    }
    const payloadHash = hashPayload(requestPayload);
    return this.barrier.withExclusiveTransaction(async transactionQuery => {
      const client: Queryable = { query:transactionQuery };
      await this.authorize(client,actor,tenantId);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[tenantId,'isolation-migration']);
      const existing = await client.query<{id:string;payload_hash:string;request_id:string}>(
        'SELECT id,payload_hash,request_id FROM foundation.isolation_migration WHERE tenant_id=$1 AND idempotency_key=$2 FOR UPDATE',
        [tenantId,idempotencyKey]);
      if (!existing.rows[0]) return undefined;
      if (existing.rows[0].payload_hash !== payloadHash) throw new TenantError('IDEMPOTENCY_CONFLICT');
      return { id:existing.rows[0].id,requestId:existing.rows[0].request_id };
    });
  }

  async start(actor: TenantContext, input: IsolationMigrationInput, idempotencyKey: string, requestId: string = randomUUID(), requestPayload?: object): Promise<{ id: string; requestId: string }> {
    assertTrustedContext(actor);
    // For an HTTP start request the source isolation mode is intentionally
    // resolved from the tenant row under the transaction's version lock.
    // Validate the immutable migration payload before opening that transaction,
    // while deferring only the source/target mode snapshot until the row is read.
    const resolveSourceMode = input.sourceIsolationMode === undefined
      && input.targetIsolationMode !== undefined && input.expectedTenantVersion !== undefined;
    const request = resolveSourceMode
      ? createIsolationMigration({ id: input.id, tenantId: input.tenantId, routeSnapshots: input.routeSnapshots,
        datasetIds: input.datasetIds, createdAt: input.createdAt })
      : createIsolationMigration(input);
    if (!validText(idempotencyKey, 200) || !validText(requestId, 200)) throw new TenantError('INVALID_INPUT');
    const payloadHash = requestPayload ? hashPayload(requestPayload) : hashPayload({
      tenantId: request.tenantId, routeSnapshots: request.routeSnapshots, datasetIds: request.datasetIds,
      targetIsolationMode: input.targetIsolationMode ?? null, expectedTenantVersion: input.expectedTenantVersion ?? null,
    });
    return this.barrier.withExclusiveTransaction(async transactionQuery => {
      const client: Queryable = { query: transactionQuery };
      await this.authorize(client, actor, request.tenantId);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [request.tenantId, 'isolation-migration']);
      const existing = await client.query<{ id: string; payload_hash: string; request_id:string }>(
        'SELECT id,payload_hash,request_id FROM foundation.isolation_migration WHERE tenant_id=$1 AND idempotency_key=$2 FOR UPDATE',
        [request.tenantId, idempotencyKey],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].payload_hash !== payloadHash) throw new TenantError('IDEMPOTENCY_CONFLICT');
        return { id: existing.rows[0].id,requestId:existing.rows[0].request_id };
      }
      let migration = request;
      if (input.targetIsolationMode !== undefined && input.expectedTenantVersion !== undefined) {
        const tenant = await client.query<{version:number|string;isolation_mode:'SHARED'|'DEDICATED'}>(
          'SELECT version,isolation_mode FROM foundation.tenant WHERE id=$1 FOR UPDATE',[request.tenantId]);
        if (!tenant.rows[0] || Number(tenant.rows[0].version) !== input.expectedTenantVersion) throw new TenantError('VERSION_CONFLICT');
        migration = createIsolationMigration({ ...input,sourceIsolationMode:tenant.rows[0].isolation_mode });
      }
      await validateSnapshots(client, migration);
      await client.query(`INSERT INTO foundation.isolation_migration
        (id,tenant_id,idempotency_key,payload_hash,authorized_subject_id,state,route_snapshots,dataset_ids,created_at,updated_at,request_id,
         source_isolation_mode,target_isolation_mode,expected_tenant_version)
        VALUES($1,$2,$3,$4,$5,'REQUESTED',$6::jsonb,$7::jsonb,$8,$8,$9,$10,$11,$12)`,
      [migration.id,migration.tenantId,idempotencyKey,payloadHash,actor.subjectId,JSON.stringify(migration.routeSnapshots),JSON.stringify(migration.datasetIds),migration.createdAt,
        requestId,migration.sourceIsolationMode ?? null,migration.targetIsolationMode ?? null,migration.expectedTenantVersion ?? null]);
      await this.recordEvent(client, migration.id, 1, actor.subjectId, 'ISOLATION_MIGRATION_REQUESTED', { tenantId: migration.tenantId });
      return { id: migration.id,requestId };
    });
  }

  async claim(actor: TenantContext, migrationId: string, owner: string, leaseMs: number, rollbackRequest = false): Promise<
    { status: 'CLAIMED'; lease: IsolationMigrationLease } | { status: 'BUSY' | 'COMPLETE' | 'CONFLICT' }> {
    assertTrustedContext(actor);
    if (!validText(migrationId, 128) || !validText(owner, 200) || !Number.isSafeInteger(leaseMs) || leaseMs < 100 || leaseMs > 300_000) {
      throw new TenantError('INVALID_INPUT');
    }
    return this.transaction(async client => {
      const row = await this.lockMigration(client, migrationId);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(client, actor, row.tenant_id);
      if (rollbackRequest ? row.state !== 'COMPLETE' : row.state === 'COMPLETE') return { status: rollbackRequest ? 'CONFLICT' : 'COMPLETE' };
      if (!['REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED','VERIFYING_TARGET','UNFREEZING',
        ...(rollbackRequest ? ['COMPLETE'] : ['FAILED']),'ROLLBACK_COPYING','ROLLBACK_VERIFYING','ROLLBACK_RESTORING','UNKNOWN','BLOCKED_AUTH'].includes(row.state)) return { status: 'CONFLICT' };
      const result = await client.query<{ owner: string; attempt: number }>(`UPDATE foundation.isolation_migration
        SET owner=$2,attempt=attempt+1,lease_until=clock_timestamp()+($3::text||' milliseconds')::interval
        WHERE id=$1 AND (lease_until IS NULL OR lease_until<=clock_timestamp())
        RETURNING owner,attempt`, [migrationId,owner,leaseMs]);
      if (!result.rows[0]) return { status: 'BUSY' };
      return { status: 'CLAIMED', lease: { id: migrationId, owner: result.rows[0].owner, attempt: result.rows[0].attempt } };
    });
  }

  async loadForExecution(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<IsolationMigration> {
    assertTrustedContext(actor);
    return this.transaction(async client => {
      const row = await this.lockMigration(client, migrationId);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.assertLease(client, row, lease);
      const migration = hydrate(row);
      try { await this.authorize(client, actor, row.tenant_id); }
      catch (error) {
        if (!isAuthorizationFailure(error) || ['COMPLETE','ROLLED_BACK','FAILED','BLOCKED_AUTH'].includes(migration.state)) throw error;
        const blockedState = advanceIsolationMigration(migration, 'AUTHORIZATION_LOST', migration.updatedAt);
        if (blockedState.state !== 'BLOCKED_AUTH' || !blockedState.resumeState) throw error;
        const blocked = await client.query<{ version: string | number; updated_at: Date | string }>(
          `UPDATE foundation.isolation_migration SET state='BLOCKED_AUTH',resume_state=$2,version=version+1,
            updated_at=GREATEST(updated_at,clock_timestamp()) WHERE id=$1 AND owner=$3 AND attempt=$4
            AND lease_until>clock_timestamp() RETURNING version,updated_at`,
          [migration.id,blockedState.resumeState,lease.owner,lease.attempt]);
        if (!blocked.rows[0]) throw new TenantError('LEASE_LOST');
        const version = Number(blocked.rows[0].version);
        await this.recordEvent(client,migration.id,version,actor.subjectId,'ISOLATION_MIGRATION_BLOCKED_AUTH',{ resumeState: blockedState.resumeState });
        const updatedAt = (blocked.rows[0].updated_at instanceof Date ? blocked.rows[0].updated_at : new Date(blocked.rows[0].updated_at)).toISOString();
        return Object.freeze({ ...blockedState,version,updatedAt });
      }
      return migration;
    });
  }

  async recordAuthorizationLoss(actor: TenantContext, migrationId: string, lease: IsolationMigrationLease): Promise<boolean> {
    assertTrustedContext(actor);
    return this.transaction(async client => {
      const row = await this.lockMigration(client,migrationId);
      if (!row) return false;
      if (lease.id !== row.id || row.owner !== lease.owner || row.attempt !== lease.attempt) return false;
      const migration = hydrate(row);
      if (['COMPLETE','ROLLED_BACK','FAILED'].includes(migration.state)) return false;
      try {
        await this.authorize(client,actor,row.tenant_id);
        if (migration.state !== 'BLOCKED_AUTH') return false;
      } catch (error) {
        if (!isAuthorizationFailure(error) || migration.state === 'BLOCKED_AUTH') throw error;
      }
      if (migration.state === 'BLOCKED_AUTH') return true;

      const resumeState = migration.state === 'UNKNOWN' ? migration.resumeState : migration.state;
      if (!resumeState) return false;
      const blocked = await client.query<{ version: string | number; updated_at: Date | string }>(
        `UPDATE foundation.isolation_migration SET state='BLOCKED_AUTH',resume_state=$1,version=version+1,
          updated_at=GREATEST(updated_at,clock_timestamp())
        WHERE id=$2 AND state=$3 AND version=$4 AND owner=$5 AND attempt=$6
        RETURNING version,updated_at`,
        [resumeState,migration.id,migration.state,migration.version,lease.owner,lease.attempt]);
      if (!blocked.rows[0]) return false;
      const version = Number(blocked.rows[0].version);
      await this.recordEvent(client,migration.id,version,actor.subjectId,'ISOLATION_MIGRATION_BLOCKED_AUTH',{ resumeState });
      return true;
    });
  }

  async getCopyReceipt(actor: TenantContext, migrationId: string, datasetId: string, lease: IsolationMigrationLease): Promise<string | null> {
    assertTrustedContext(actor);
    return this.transaction(async client => {
      const row = await this.lockMigration(client, migrationId);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(client, actor, row.tenant_id);
      await this.assertLease(client, row, lease);
      const migration = hydrate(row);
      if (!migration.datasetIds.includes(datasetId)) throw new TenantError('INVALID_INPUT');
      const result = await client.query<{ receipt_reference: string }>(
        'SELECT receipt_reference FROM foundation.isolation_migration_copy_receipt WHERE migration_id=$1 AND dataset_id=$2',
        [migrationId,datasetId]);
      return result.rows[0]?.receipt_reference ?? null;
    });
  }

  async checkpoint(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void> {
    assertTrustedContext(actor);
    await this.barrier.withExclusiveTransaction(async transactionQuery => {
      const query: Queryable = { query: transactionQuery };
      const row = await this.lockMigration(query, lease.id);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(query, actor, row.tenant_id);
      await this.assertLease(query, row, lease);
      await this.updateState(query, actor, row, lease, expectedVersion, next);
    });
  }

  async checkpointCopy(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration,
    datasetId: string, operationKey: string, receiptReference: string): Promise<void> {
    assertTrustedContext(actor);
    await this.barrier.withExclusiveTransaction(async transactionQuery => {
      const query: Queryable = { query: transactionQuery };
      const row = await this.lockMigration(query, lease.id);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(query, actor, row.tenant_id);
      await this.assertLease(query, row, lease);
      const current = hydrate(row);
      if ((current.state !== 'COPYING' && !(current.state === 'UNKNOWN' && current.resumeState === 'COPYING'))
        || current.datasetIds[current.cursor] !== datasetId
        || operationKey !== `isolation-migration:${encodeURIComponent(current.id)}:copy:${encodeURIComponent(datasetId)}`
        || !validText(receiptReference, 512)) throw new TenantError('CONFLICT');
      await query.query(`INSERT INTO foundation.isolation_migration_copy_receipt(migration_id,dataset_id,operation_key,receipt_reference)
        VALUES($1,$2,$3,$4) ON CONFLICT(migration_id,dataset_id) DO NOTHING`, [current.id,datasetId,operationKey,receiptReference]);
      const stored = await query.query<{ operation_key: string; receipt_reference: string }>(
        'SELECT operation_key,receipt_reference FROM foundation.isolation_migration_copy_receipt WHERE migration_id=$1 AND dataset_id=$2 FOR UPDATE',
        [current.id,datasetId]);
      if (stored.rows[0]?.operation_key !== operationKey || stored.rows[0]?.receipt_reference !== receiptReference) throw new TenantError('CONFLICT');
      await this.updateState(query, actor, row, lease, expectedVersion, next);
    });
  }

  async switchRoutes(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void> {
    assertTrustedContext(actor);
    await this.barrier.withExclusiveTransaction(async transactionQuery => {
      const query: Queryable = { query: transactionQuery };
      const row = await this.lockMigration(query, lease.id);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(query, actor, row.tenant_id);
      await this.assertLease(query, row, lease);
      const current = hydrate(row);
      if (current.state !== 'ALL_FROZEN' || next.state !== 'SWITCHED' || current.version !== expectedVersion
        || next.id !== current.id || next.version !== expectedVersion + 1) throw new TenantError('VERSION_CONFLICT');
      const freeze = await query.query<{ mode: string }>(
        'SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2 FOR UPDATE', [current.tenantId,current.id]);
      if (freeze.rows[0]?.mode !== 'ALL_FROZEN') throw new TenantError('CONFLICT');

      // 全局排他屏障已排空在途许可；仍需挡住此前已提交但尚未对账的外部副作用。
      const unresolved = await query.query(
        "SELECT 1 FROM foundation.security_effect WHERE target_tenant_id=$1 AND route_id=ANY($2::text[]) AND state IN ('STARTED','UNKNOWN') LIMIT 1",
        [current.tenantId,current.routeSnapshots.map(snapshot => snapshot.routeId)]);
      if (unresolved.rowCount !== 0) throw new TenantError('CONFLICT');

      await validateSnapshots(query, current);
      if (current.sourceIsolationMode !== undefined && current.targetIsolationMode !== undefined && current.expectedTenantVersion !== undefined) {
        const tenant = await query.query(`UPDATE foundation.tenant SET isolation_mode=$1,version=version+1
          WHERE id=$2 AND isolation_mode=$3 AND version=$4`,
          [current.targetIsolationMode,current.tenantId,current.sourceIsolationMode,current.expectedTenantVersion]);
        if (tenant.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      }
      for (const snapshot of current.routeSnapshots) {
        const changed = await query.query(`WITH changed_binding AS (
            UPDATE foundation.datasource_binding SET source_id=$1,version=version+1
            WHERE id=$2 AND tenant_id=$3 AND source_id=$5 AND version=$4 AND state='ACTIVE' AND version<2147483647
            RETURNING version
          )
          UPDATE foundation.data_route r SET source_id=$1,binding_version=changed_binding.version,version=r.version+1
          FROM changed_binding
          WHERE r.id=$6 AND r.binding_id=$2 AND r.source_id=$5 AND r.binding_version=$4
            AND r.version=$7 AND r.version<2147483647`,
        [snapshot.targetSourceId,snapshot.bindingId,snapshot.tenantId,snapshot.bindingVersion,snapshot.sourceId,snapshot.routeId,snapshot.version]);
        if (changed.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      }
      await this.updateState(query, actor, row, lease, expectedVersion, next, true);
    });
  }
  async unfreeze(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void> {
    assertTrustedContext(actor);
    await this.barrier.withExclusiveTransaction(async transactionQuery => {
      const query: Queryable = { query: transactionQuery };
      const row = await this.lockMigration(query, lease.id);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(query, actor, row.tenant_id);
      await this.assertLease(query, row, lease);
      const current = hydrate(row);
      if (current.state !== 'UNFREEZING' || next.state !== 'COMPLETE' || current.version !== expectedVersion
        || next.id !== current.id || next.version !== expectedVersion + 1) throw new TenantError('VERSION_CONFLICT');
      const freeze = await query.query<{ mode: string }>(
        'SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2 FOR UPDATE', [current.tenantId,current.id]);
      if (freeze.rows[0]?.mode !== 'ALL_FROZEN') throw new TenantError('CONFLICT');
      await validateSwitchedSnapshots(query, current);
      const unresolved = await query.query(
        "SELECT 1 FROM foundation.security_effect WHERE target_tenant_id=$1 AND route_id=ANY($2::text[]) AND state IN ('STARTED','UNKNOWN') LIMIT 1",
        [current.tenantId,current.routeSnapshots.map(snapshot => snapshot.routeId)]);
      if (unresolved.rowCount !== 0) throw new TenantError('CONFLICT');
      const deleted = await query.query('DELETE FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2 AND mode=\'ALL_FROZEN\'',
        [current.tenantId,current.id]);
      if (deleted.rowCount !== 1) throw new TenantError('CONFLICT');
      await this.updateState(query, actor, row, lease, expectedVersion, next, true);
    });
  }

  async beginRollback(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void> {
    assertTrustedContext(actor);
    await this.barrier.withExclusiveTransaction(async transactionQuery => {
      const query: Queryable = { query: transactionQuery };
      const row = await this.lockMigration(query, lease.id);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(query, actor, row.tenant_id);
      await this.assertLease(query, row, lease);
      const current = hydrate(row);
      if (current.state !== 'COMPLETE' || next.state !== 'ROLLBACK_COPYING' || current.version !== expectedVersion
        || next.id !== current.id || next.version !== expectedVersion + 1) throw new TenantError('VERSION_CONFLICT');
      await validateSwitchedSnapshots(query,current);
      const unresolved = await query.query(
        "SELECT 1 FROM foundation.security_effect WHERE target_tenant_id=$1 AND route_id=ANY($2::text[]) AND state IN ('STARTED','UNKNOWN') LIMIT 1",
        [current.tenantId,current.routeSnapshots.map(snapshot => snapshot.routeId)]);
      if (unresolved.rowCount !== 0) throw new TenantError('CONFLICT');
      await query.query(`INSERT INTO foundation.security_freeze(tenant_id,mode,migration_id)
        VALUES($1,'ALL_FROZEN',$2) ON CONFLICT(tenant_id) DO NOTHING`, [current.tenantId,current.id]);
      const freeze = await query.query<{ mode: string; migration_id: string }>(
        'SELECT mode,migration_id FROM foundation.security_freeze WHERE tenant_id=$1 FOR UPDATE',[current.tenantId]);
      if (freeze.rows[0]?.migration_id !== current.id || freeze.rows[0]?.mode !== 'ALL_FROZEN') throw new TenantError('TENANT_FROZEN');
      await this.updateState(query,actor,row,lease,expectedVersion,next,true);
    });
  }

  async checkpointRollbackCopy(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration,
    datasetId: string, operationKey: string, receiptReference: string): Promise<void> {
    assertTrustedContext(actor);
    await this.barrier.withExclusiveTransaction(async transactionQuery => {
      const query: Queryable = { query: transactionQuery };
      const row = await this.lockMigration(query,lease.id);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(query,actor,row.tenant_id);
      await this.assertLease(query,row,lease);
      const current = hydrate(row);
      if ((current.state !== 'ROLLBACK_COPYING' && !(current.state === 'UNKNOWN' && current.resumeState === 'ROLLBACK_COPYING'))
        || current.datasetIds[current.cursor] !== datasetId
        || operationKey !== `isolation-migration:${encodeURIComponent(current.id)}:rollback-copy:${encodeURIComponent(datasetId)}`
        || !validText(receiptReference,512)) throw new TenantError('CONFLICT');
      await query.query(`INSERT INTO foundation.isolation_migration_rollback_receipt(migration_id,dataset_id,operation_key,receipt_reference)
        VALUES($1,$2,$3,$4) ON CONFLICT(migration_id,dataset_id) DO NOTHING`,[current.id,datasetId,operationKey,receiptReference]);
      const stored = await query.query<{ operation_key: string; receipt_reference: string }>(
        'SELECT operation_key,receipt_reference FROM foundation.isolation_migration_rollback_receipt WHERE migration_id=$1 AND dataset_id=$2 FOR UPDATE',
        [current.id,datasetId]);
      if (stored.rows[0]?.operation_key !== operationKey || stored.rows[0]?.receipt_reference !== receiptReference) throw new TenantError('CONFLICT');
      await this.updateState(query,actor,row,lease,expectedVersion,next);
    });
  }

  async getRollbackCopyReceipt(actor: TenantContext, migrationId: string, datasetId: string, lease: IsolationMigrationLease): Promise<string | null> {
    assertTrustedContext(actor);
    return this.transaction(async client => {
      const row = await this.lockMigration(client,migrationId);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(client,actor,row.tenant_id);
      await this.assertLease(client,row,lease);
      const migration = hydrate(row);
      if (!migration.datasetIds.includes(datasetId)) throw new TenantError('INVALID_INPUT');
      const result = await client.query<{ receipt_reference: string }>(
        'SELECT receipt_reference FROM foundation.isolation_migration_rollback_receipt WHERE migration_id=$1 AND dataset_id=$2',
        [migrationId,datasetId]);
      return result.rows[0]?.receipt_reference ?? null;
    });
  }

  async restoreRoutes(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void> {
    assertTrustedContext(actor);
    await this.barrier.withExclusiveTransaction(async transactionQuery => {
      const query: Queryable = { query: transactionQuery };
      const row = await this.lockMigration(query,lease.id);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(query,actor,row.tenant_id);
      await this.assertLease(query,row,lease);
      const current = hydrate(row);
      if (current.state !== 'ROLLBACK_RESTORING' || next.state !== 'ROLLED_BACK' || current.version !== expectedVersion
        || next.id !== current.id || next.version !== expectedVersion + 1) throw new TenantError('VERSION_CONFLICT');
      const freeze = await query.query<{ mode: string }>(
        'SELECT mode FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2 FOR UPDATE',[current.tenantId,current.id]);
      if (freeze.rows[0]?.mode !== 'ALL_FROZEN') throw new TenantError('CONFLICT');
      await validateSwitchedSnapshots(query,current);
      const unresolved = await query.query(
        "SELECT 1 FROM foundation.security_effect WHERE target_tenant_id=$1 AND route_id=ANY($2::text[]) AND state IN ('STARTED','UNKNOWN') LIMIT 1",
        [current.tenantId,current.routeSnapshots.map(snapshot => snapshot.routeId)]);
      if (unresolved.rowCount !== 0) throw new TenantError('CONFLICT');
      for (const snapshot of current.routeSnapshots) {
        const changed = await query.query(`WITH changed_binding AS (
            UPDATE foundation.datasource_binding SET source_id=$1,version=version+1
            WHERE id=$2 AND tenant_id=$3 AND source_id=$5 AND version=$4 AND state='ACTIVE' AND version<2147483647
            RETURNING version
          )
          UPDATE foundation.data_route r SET source_id=$1,binding_version=changed_binding.version,version=r.version+1
          FROM changed_binding
          WHERE r.id=$6 AND r.binding_id=$2 AND r.source_id=$5 AND r.binding_version=$4
            AND r.version=$7 AND r.version<2147483647`,
        [snapshot.sourceId,snapshot.bindingId,snapshot.tenantId,snapshot.bindingVersion+1,snapshot.targetSourceId,
          snapshot.routeId,snapshot.version+1]);
        if (changed.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      }
      if (current.sourceIsolationMode !== undefined && current.targetIsolationMode !== undefined && current.expectedTenantVersion !== undefined) {
        const tenant = await query.query(`UPDATE foundation.tenant SET isolation_mode=$1,version=version+1
          WHERE id=$2 AND isolation_mode=$3 AND version=$4`,
          [current.sourceIsolationMode,current.tenantId,current.targetIsolationMode,current.expectedTenantVersion+1]);
        if (tenant.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
      }
      const deleted = await query.query("DELETE FROM foundation.security_freeze WHERE tenant_id=$1 AND migration_id=$2 AND mode='ALL_FROZEN'",
        [current.tenantId,current.id]);
      if (deleted.rowCount !== 1) throw new TenantError('CONFLICT');
      await this.updateState(query,actor,row,lease,expectedVersion,next,true);
    });
  }

  async restoreAuthorization(actor: TenantContext, lease: IsolationMigrationLease, expectedVersion: number, next: IsolationMigration): Promise<void> {
    assertTrustedContext(actor);
    await this.barrier.withExclusiveTransaction(async transactionQuery => {
      const query: Queryable = { query: transactionQuery };
      const row = await this.lockMigration(query,lease.id);
      if (!row) throw new TenantError('NOT_FOUND');
      await this.authorize(query,actor,row.tenant_id);
      await this.assertLease(query,row,lease);
      const current = hydrate(row);
      if (current.state !== 'BLOCKED_AUTH' || !current.resumeState || next.state !== current.resumeState
        || current.version !== expectedVersion || next.id !== current.id || next.version !== expectedVersion + 1) {
        throw new TenantError('VERSION_CONFLICT');
      }
      await this.updateState(query,actor,row,lease,expectedVersion,next);
    });
  }

  private async updateState(client: Queryable, actor: TenantContext, row: MigrationRow, lease: IsolationMigrationLease,
    expectedVersion: number, next: IsolationMigration, operationValidated = false): Promise<void> {
    const current = hydrate(row);
    if (current.version !== expectedVersion || next.id !== current.id || next.version !== expectedVersion + 1) throw new TenantError('VERSION_CONFLICT');
    if (!isAllowedCheckpoint(current, next, operationValidated)) throw new TenantError('CONFLICT');
    if (current.state === 'REQUESTED' && next.state === 'WRITE_FROZEN') {
      await client.query(`INSERT INTO foundation.security_freeze(tenant_id,mode,migration_id)
        VALUES($1,'WRITE_FROZEN',$2) ON CONFLICT(tenant_id) DO NOTHING`, [current.tenantId,current.id]);
      const freeze = await client.query('SELECT migration_id FROM foundation.security_freeze WHERE tenant_id=$1 FOR UPDATE', [current.tenantId]);
      if (freeze.rows[0]?.migration_id !== current.id) throw new TenantError('TENANT_FROZEN');
    }
    if (current.state === 'VERIFYING' && next.state === 'ALL_FROZEN') {
      const freeze = await client.query(`UPDATE foundation.security_freeze SET mode='ALL_FROZEN'
        WHERE tenant_id=$1 AND migration_id=$2 AND mode='WRITE_FROZEN'`, [current.tenantId,current.id]);
      if (freeze.rowCount !== 1) throw new TenantError('CONFLICT');
    }
    const result = await client.query(`UPDATE foundation.isolation_migration SET state=$1,resume_state=$2,cursor=$3,
      version=$4,updated_at=$5 WHERE id=$6 AND version=$7 AND owner=$8 AND attempt=$9 AND lease_until>clock_timestamp()`,
    [next.state,next.resumeState,next.cursor,next.version,next.updatedAt,current.id,expectedVersion,lease.owner,lease.attempt]);
    if (result.rowCount !== 1) throw new TenantError('LEASE_LOST');
    await this.recordEvent(client, current.id, next.version, actor.subjectId, `ISOLATION_MIGRATION_${next.state}`, { cursor: next.cursor });
  }

  private async assertLease(client: Queryable, row: MigrationRow, lease: IsolationMigrationLease): Promise<void> {
    const valid = await client.query(`SELECT 1 FROM foundation.isolation_migration
      WHERE id=$1 AND owner=$2 AND attempt=$3 AND lease_until>clock_timestamp()`, [row.id,lease.owner,lease.attempt]);
    if (lease.id !== row.id || valid.rowCount !== 1) throw new TenantError('LEASE_LOST');
  }

  private async authorize(client: Queryable, actor: TenantContext, tenantId: string): Promise<void> {
    const identity = await client.query(`SELECT 1 FROM foundation.identity_session s JOIN foundation.identity_subject i ON i.id=s.subject_id
      WHERE s.id::text=$1 AND i.id=$2 AND i.enabled AND i.session_version=$3 AND s.session_version=i.session_version
      AND s.expires_at>clock_timestamp()`, [actor.sessionRef,actor.subjectId,actor.identityVersion]);
    if (identity.rowCount !== 1) throw new TenantError('UNAUTHENTICATED');
    const permission = await client.query(`SELECT 1 FROM foundation.administrator a WHERE a.subject_id=$1 AND a.state='ACTIVE'
      AND (a.actions @> ARRAY['tenant:isolation-migrate']::text[] OR a.actions @> ARRAY['*']::text[])
      AND (a.scope_type='PLATFORM' OR (a.scope_type='SUBTREE' AND EXISTS(
        SELECT 1 FROM foundation.tenant_closure c WHERE c.ancestor_id=a.scope_tenant_id AND c.descendant_id=$2))) LIMIT 1`,
    [actor.subjectId,tenantId]);
    if (permission.rowCount !== 1) throw new TenantError('FORBIDDEN');
  }

  private async lockMigration(client: Queryable, id: string): Promise<MigrationRow | undefined> {
    const result = await client.query<MigrationRow>('SELECT * FROM foundation.isolation_migration WHERE id=$1 FOR UPDATE', [id]);
    return result.rows[0];
  }

  private async recordEvent(client: Queryable, id: string, version: number, subjectId: string, type: string, payload: object): Promise<void> {
    const scope = (await client.query<{ tenant_id: string; request_id: string }>(
      'SELECT tenant_id,request_id FROM foundation.isolation_migration WHERE id=$1',[id])).rows[0];
    if (!scope?.tenant_id) throw new TenantError('CONFLICT');
    const eventId = randomUUID();
    await client.query('INSERT INTO foundation.audit(event_id,aggregate_id,aggregate_version,actor_id,action,request_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())',
      [eventId,id,version,subjectId,type,scope.request_id]);
    await insertValidatedOutbox(client.query.bind(client),{ eventId,aggregateId:id,aggregateVersion:version,type,
      payload:{ ...payload,migrationId:id,tenantId:scope.tenant_id },occurredAt:new Date().toISOString() });
  }

  private async transaction<T>(work: (client: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { try { await client.query('ROLLBACK'); } catch { /* 保留原始错误 */ } throw error; }
    finally { client.release(); }
  }
}

/** 通用checkpoint只接受Core状态机能产生的单步结果，防止调用方伪造终态。 */
function isAllowedCheckpoint(current: IsolationMigration, next: IsolationMigration, operationValidated: boolean): boolean {
  const events = ['WRITE_FROZEN','COPY_STARTED','DATASET_COPIED','DATASET_VERIFIED','ROUTES_SWITCHED',
    'TARGET_VERIFY_STARTED','TARGET_VERIFIED','UNFROZEN','AUTHORIZATION_LOST','AUTHORIZATION_RESTORED',
    'OUTCOME_UNKNOWN','OPERATION_FAILED','VERIFICATION_FAILED','ROLLBACK_REQUESTED','FAILURE_RETRY_REQUESTED',
    'ROLLBACK_DATASET_COPIED','ROLLBACK_DATASET_VERIFIED','ROLLBACK_ROUTES_RESTORED'] as const;
  const operationEvents = new Set(['ROUTES_SWITCHED','UNFROZEN','ROLLBACK_REQUESTED','ROLLBACK_ROUTES_RESTORED']);
  if (!operationValidated && operationEvents.size && events.some(event => {
    if (!operationEvents.has(event)) return false;
    try {
      const expected = advanceIsolationMigration(current, event, next.updatedAt);
      return expected.state === next.state && expected.version === next.version && expected.cursor === next.cursor;
    } catch { return false; }
  })) return false;
  const bases = current.state === 'UNKNOWN' && current.resumeState
    ? [{ ...current, state: current.resumeState, resumeState: null } as IsolationMigration]
    : [current];
  return bases.some(base => events.some(event => {
    try {
      const expected = advanceIsolationMigration(base, event, next.updatedAt);
      return expected.id === next.id && expected.tenantId === next.tenantId && expected.state === next.state
        && expected.resumeState === next.resumeState && expected.cursor === next.cursor
        && expected.version === next.version && expected.updatedAt === next.updatedAt
        && expected.createdAt === next.createdAt
        && JSON.stringify(expected.routeSnapshots) === JSON.stringify(next.routeSnapshots)
        && JSON.stringify(expected.datasetIds) === JSON.stringify(next.datasetIds);
    } catch { return false; }
  }));
}

async function validateSnapshots(client: Queryable, migration: IsolationMigration): Promise<void> {
  const tenant = await client.query<{ local_state: string; provisioning_state: string }>(
    'SELECT local_state,provisioning_state FROM foundation.tenant WHERE id=$1 FOR SHARE', [migration.tenantId]);
  if (tenant.rows[0]?.local_state !== 'ACTIVE' || tenant.rows[0]?.provisioning_state !== 'READY') throw new TenantError('CONFLICT');
  const routed = await client.query<{ binding_id: string }>(
    `SELECT b.id AS binding_id
      FROM foundation.datasource_binding b
      LEFT JOIN foundation.data_route r ON r.binding_id=b.id
      LEFT JOIN foundation.registry_node source ON source.category='DATASOURCE' AND source.id=r.source_id
      WHERE b.tenant_id=$1 AND b.state='ACTIVE' AND (r.id IS NULL OR r.binding_version<>b.version OR source.id IS NULL
        OR source.node_type IS DISTINCT FROM 'SOURCE' OR source.state IS DISTINCT FROM 'ACTIVE'
        OR source.secret_configured IS DISTINCT FROM true)
      ORDER BY b.id`, [migration.tenantId]);
  if (routed.rowCount !== 0) throw new TenantError('VERSION_CONFLICT');
  const current = await client.query<{ binding_id: string; route_id: string; module_id: string; alias: string;
    source_id: string; binding_version: number; route_version: number }>(
    `SELECT b.id AS binding_id,r.id AS route_id,b.module_id,b.alias,r.source_id,b.version::int AS binding_version,r.version AS route_version
      FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id AND r.binding_version=b.version
      JOIN foundation.registry_node source ON source.category='DATASOURCE' AND source.id=r.source_id AND source.node_type='SOURCE'
        AND source.state='ACTIVE' AND source.secret_configured
      WHERE b.tenant_id=$1 AND b.state='ACTIVE' ORDER BY b.id`, [migration.tenantId]);
  if (current.rowCount !== migration.routeSnapshots.length) throw new TenantError('VERSION_CONFLICT');
  for (const route of current.rows) {
    const snapshot = migration.routeSnapshots.find(item => item.bindingId === route.binding_id);
    if (!snapshot || snapshot.routeId !== route.route_id || snapshot.moduleId !== route.module_id || snapshot.alias !== route.alias
      || snapshot.sourceId !== route.source_id || snapshot.bindingVersion !== route.binding_version || snapshot.version !== route.route_version) {
      throw new TenantError('VERSION_CONFLICT');
    }
  }
  for (const snapshot of migration.routeSnapshots) {
    const result = await client.query(`SELECT 1 FROM foundation.datasource_binding b JOIN foundation.data_route r
      ON r.binding_id=b.id AND r.binding_version=b.version JOIN foundation.registry_node source
      ON source.category='DATASOURCE' AND source.id=r.source_id AND source.node_type='SOURCE'
      JOIN foundation.registry_node target ON target.category='DATASOURCE' AND target.id=$5 AND target.node_type='SOURCE'
      WHERE b.id=$1 AND b.tenant_id=$2 AND b.module_id=$3 AND b.alias=$4 AND b.version=$6
        AND r.id=$7 AND r.source_id=$8 AND r.version=$9 AND target.state='ACTIVE' AND target.secret_configured`,
    [snapshot.bindingId,snapshot.tenantId,snapshot.moduleId,snapshot.alias,snapshot.targetSourceId,snapshot.bindingVersion,snapshot.routeId,snapshot.sourceId,snapshot.version]);
    if (result.rowCount !== 1) throw new TenantError('VERSION_CONFLICT');
  }
}

async function validateSwitchedSnapshots(client: Queryable, migration: IsolationMigration): Promise<void> {
  const tenant = await client.query<{ local_state: string; provisioning_state: string }>(
    'SELECT local_state,provisioning_state FROM foundation.tenant WHERE id=$1 FOR SHARE', [migration.tenantId]);
  if (tenant.rows[0]?.local_state !== 'ACTIVE' || tenant.rows[0]?.provisioning_state !== 'READY') throw new TenantError('CONFLICT');
  const current = await client.query<{ binding_id: string; route_id: string; source_id: string; binding_version: number; route_version: number }>(
    `SELECT b.id AS binding_id,r.id AS route_id,r.source_id,b.version::int AS binding_version,r.version AS route_version
      FROM foundation.datasource_binding b JOIN foundation.data_route r ON r.binding_id=b.id AND r.binding_version=b.version
      JOIN foundation.registry_node source ON source.category='DATASOURCE' AND source.id=r.source_id
        AND source.node_type='SOURCE' AND source.state='ACTIVE' AND source.secret_configured
      WHERE b.tenant_id=$1 AND b.state='ACTIVE' ORDER BY b.id`, [migration.tenantId]);
  if (current.rowCount !== migration.routeSnapshots.length) throw new TenantError('VERSION_CONFLICT');
  for (const route of current.rows) {
    const snapshot = migration.routeSnapshots.find(item => item.bindingId === route.binding_id);
    if (!snapshot || snapshot.routeId !== route.route_id || snapshot.targetSourceId !== route.source_id
      || route.binding_version !== snapshot.bindingVersion + 1 || route.route_version !== snapshot.version + 1) {
      throw new TenantError('VERSION_CONFLICT');
    }
  }
}

function hydrate(row: MigrationRow): IsolationMigration {
  const json = <T>(value: T | string): T => typeof value === 'string' ? JSON.parse(value) as T : value;
  const date = (value: Date | string): string => value instanceof Date ? value.toISOString() : new Date(value).toISOString();
  try {
    const createdAt = date(row.created_at);
    const base = createIsolationMigration({ id: row.id, tenantId: row.tenant_id,
      routeSnapshots: json(row.route_snapshots), datasetIds: json(row.dataset_ids), createdAt,
      ...(row.source_isolation_mode ? { sourceIsolationMode: row.source_isolation_mode } : {}),
      ...(row.target_isolation_mode ? { targetIsolationMode: row.target_isolation_mode } : {}),
      ...(row.expected_tenant_version !== null ? { expectedTenantVersion: Number(row.expected_tenant_version) } : {}) });
    const migration = Object.freeze({ ...base, state: row.state, resumeState: row.resume_state,
      cursor: row.cursor, version: Number(row.version), updatedAt: date(row.updated_at) });
    if (!isValidIsolationMigrationSnapshot(migration)) throw new TenantError('CONFLICT');
    return migration;
  } catch (error) {
    if (error instanceof TenantError && error.code === 'CONFLICT') throw error;
    throw new TenantError('CONFLICT');
  }
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim() === value;
}

function decodeListCursor(value: string, tenantId: string): MigrationListCursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') throw new Error();
    const cursor = parsed as Partial<MigrationListCursor>;
    if (cursor.version !== 1 || cursor.tenantId !== tenantId || !validText(cursor.id,128)
      || typeof cursor.createdAt !== 'string' || !Number.isFinite(Date.parse(cursor.createdAt))) throw new Error();
    return { version:1,tenantId,createdAt:cursor.createdAt,id:cursor.id };
  } catch { throw new TenantError('INVALID_INPUT'); }
}

function encodeListCursor(cursor: MigrationListCursor): string {
  return Buffer.from(JSON.stringify(cursor),'utf8').toString('base64url');
}

function positiveInteger(value: number | string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new TenantError('CONFLICT');
  return parsed;
}

function nonnegativeInteger(value: number | string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TenantError('CONFLICT');
  return parsed;
}

function requireRequestId(value: string): string {
  if (!validText(value,200)) throw new TenantError('CONFLICT');
  return value;
}

function hashPayload(payload: object): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function isAuthorizationFailure(error: unknown): boolean {
  return error instanceof TenantError && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED');
}
