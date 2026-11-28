import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { after, test } from 'node:test';
import { Client } from 'pg';
import { PgTenantDatabaseProvider } from '../../packages/tenant-postgres/src/index.js';
import type { PgProvisioningTarget, PgTenantDatabaseProviderOptions } from '../../packages/tenant-postgres/src/index.js';
import type { ProvisioningProviderInput } from '@ts-foundation/tenant-core';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(async () => fixture.close());

const adminRef = 'admin-ref';
const runtimeSecrets = new Map<string, { username: string; password: string }>();
let runtimeWriteCount = 0;
let target: PgProvisioningTarget = {
  kind: 'CREATE_NEW', host: fixture.host, port: fixture.port, adminDatabase: 'foundation_test',
  adminSecretRef: adminRef, targetIdentity: 'profile-identity-a',
};

function provider(overrides: Partial<PgTenantDatabaseProviderOptions> = {}): PgTenantDatabaseProvider {
  return new PgTenantDatabaseProvider({
    assertExecutionLease: async () => true,
    resolveTarget: async () => target,
    resolveCredential: async (secretRef, purpose) => {
      if (secretRef === adminRef && purpose === 'ADMIN') return { username: 'postgres', password: 'fixture-only' };
      return runtimeSecrets.get(secretRef) ?? null;
    },
    writeRuntimeCredential: async request => {
      runtimeWriteCount++;
      const secretRef = `runtime-ref-${randomUUID()}`;
      runtimeSecrets.set(secretRef, { username: request.username, password: request.password });
      return { secretRef, receiptRef: `receipt-${randomUUID()}` };
    },
    connectionTimeoutMs: 200,
    ...overrides,
  });
}

test('stale lease is rejected before resolving a target or issuing provider effects', async () => {
  let targetReads = 0;
  const adapter = provider({
    assertExecutionLease: async () => false,
    resolveTarget: async () => { targetReads++; return target; },
  });
  const request = input();
  assert.equal((await adapter.create(request)).status, 'FAILED_NO_EFFECT');
  assert.equal((await adapter.lookup(request)).status, 'UNKNOWN');
  assert.equal((await adapter.adopt(request)).status, 'FAILED_NO_EFFECT');
  const migration = { ...request, migrationPolicyId: 'tenant-schema-v1' };
  assert.equal((await adapter.applyApprovedMigrations(migration)).status, 'FAILED_NO_EFFECT');
  assert.equal((await adapter.verify(migration)).status, 'FAILED_NO_EFFECT');
  assert.equal(targetReads, 0);
});

test('lease loss immediately after CREATE DATABASE preserves the database and stops later provider effects', async () => {
  resetTarget();
  let leaseChecks = 0;
  const writesBefore = runtimeWriteCount;
  const request = input();
  const adapter = provider({ assertExecutionLease: async () => ++leaseChecks < 3 });

  assert.equal((await adapter.create(request)).status,'UNKNOWN');
  assert.equal(leaseChecks,3);
  assert.equal(runtimeWriteCount,writesBefore,'a stale worker must not continue to secret writes');
  const databaseName = `tf_${createHash('sha256').update(`${request.workflowId}:p${request.planVersion}`).digest('hex').slice(0,32)}`;
  fixture.trackDatabase(databaseName);
  const database = await fixture.admin.query<{ present: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1) AS present',[databaseName]);
  assert.equal(database.rows[0]?.present,true,'the irreversible database is preserved for reconciliation');
  assert.deepEqual(await targetClientCheck(databaseName),{ identity:null,markerTable:null,schemaVersion:null },
    'lease loss must stop before creating ownership metadata');
});

function input(workflowId = `workflow-${randomUUID()}`): ProvisioningProviderInput {
  return { workflowId, tenantId: `tenant-${randomUUID()}`, planVersion: 1,
    operationKey: `provision:${workflowId}:p1:create:a1`, providerId: 'postgres', targetRef: 'target-ref-a',
    lease: { id: workflowId, owner: 'worker-a', attempt: 1 } };
}

function resetTarget(): void {
  target = { kind: 'CREATE_NEW', host: fixture.host, port: fixture.port, adminDatabase: 'foundation_test',
    adminSecretRef: adminRef, targetIdentity: 'profile-identity-a' };
}

test('CREATE persists a marker, returns an opaque runtime ref, and supports approved idempotent migration/verification', async () => {
  resetTarget();
  const request = input();
  const adapter = provider();
  const created = await adapter.create(request);
  assert.equal(created.status, 'CONFIRMED');
  assert.equal(created.ownership, 'CREATED_BY_JOB');
  assert.ok(created.resourceRef?.startsWith('tf_'));
  assert.ok(created.runtimeSecretRef?.startsWith('runtime-ref-'));
  const databaseName = created.resourceRef!;
  fixture.trackDatabase(databaseName);

  const replay = await adapter.lookup(request);
  assert.equal(replay.status, 'CONFIRMED');
  assert.equal(replay.resourceRef, databaseName);
  assert.equal(replay.runtimeSecretRef, created.runtimeSecretRef);

  const migrationInput = { ...request, migrationPolicyId: 'tenant-schema-v1' };
  assert.equal((await adapter.verify(migrationInput)).status, 'FAILED_NO_EFFECT');
  assert.equal((await adapter.applyApprovedMigrations(migrationInput)).status, 'CONFIRMED');
  assert.equal((await adapter.applyApprovedMigrations(migrationInput)).status, 'CONFIRMED');
  const versionClient = new Client(fixture.adminConfig(databaseName));
  let version: string;
  try {
    await versionClient.connect();
    version = (await versionClient.query<{ n: string }>('SELECT count(*)::text AS n FROM foundation_private.schema_version')).rows[0]!.n;
  } finally { await versionClient.end(); }
  assert.equal(version, '1');
  assert.equal((await adapter.verify(migrationInput)).status, 'CONFIRMED');
  const futureClient = new Client(fixture.adminConfig(databaseName));
  try {
    await futureClient.connect();
    await futureClient.query("INSERT INTO foundation_private.schema_version(version,migration_id) VALUES(2,'future-schema-v2')");
  } finally { await futureClient.end(); }
  assert.equal((await adapter.verify(migrationInput)).status, 'FAILED_NO_EFFECT');
  assert.equal((await adapter.applyApprovedMigrations(migrationInput)).status, 'FAILED_NO_EFFECT');

  const app = runtimeSecrets.get(created.runtimeSecretRef!)!;
  const runtime = new Client({ ...fixture.adminConfig(databaseName), user: app.username, password: app.password });
  try {
    await runtime.connect();
    const identity = await runtime.query<{ database: string; role: string }>('SELECT current_database() AS database,current_user AS role');
    assert.deepEqual(identity.rows[0], { database: databaseName, role: app.username });
    await assert.rejects(runtime.query('CREATE TABLE public.runtime_must_not_own_objects(id integer)'));
    await assert.rejects(runtime.query('SELECT * FROM foundation_private.schema_version'));
  } finally { await runtime.end(); }
  const role = await fixture.admin.query<{ super: boolean; bypass: boolean; createdb: boolean; createrole: boolean; owner: boolean }>(`SELECT r.rolsuper AS super,r.rolbypassrls AS bypass,r.rolcreatedb AS createdb,
    r.rolcreaterole AS createrole,d.datdba=r.oid AS owner FROM pg_roles r CROSS JOIN pg_database d
    WHERE r.rolname=$1 AND d.datname=$2`, [app.username, databaseName]);
  assert.deepEqual(role.rows[0], { super: false, bypass: false, createdb: false, createrole: false, owner: false });
  const markerClient = new Client(fixture.adminConfig(databaseName));
  try {
    await markerClient.connect();
    const stored = await markerClient.query<{ runtime_secret_ref: string; state: string }>(
      'SELECT runtime_secret_ref,state FROM foundation_private.provisioning_marker WHERE operation_key=$1', [request.operationKey]);
    assert.equal(JSON.stringify(stored.rows).includes(app.password), false);
    assert.equal(stored.rows[0]?.runtime_secret_ref, created.runtimeSecretRef);
  } finally { await markerClient.end(); }
  assert.equal(Object.hasOwn(adapter, 'drop'), false);
});

test('controlled evidence reconciliation confirms a pending CREATE marker without provider-side writes', async () => {
  resetTarget();
  const request = input();
  const adapter = provider();
  const created = await adapter.create(request);
  assert.equal(created.status, 'CONFIRMED');
  if (created.status !== 'CONFIRMED' || !created.resourceRef || !created.runtimeSecretRef) assert.fail('expected created database');
  const resourceRef = created.resourceRef!;
  const runtimeSecretRef = created.runtimeSecretRef!;
  fixture.trackDatabase(resourceRef);
  const markerClient = new Client(fixture.adminConfig(resourceRef));
  await markerClient.connect();
  try {
    await markerClient.query(`UPDATE foundation_private.provisioning_marker SET state='PENDING',runtime_secret_ref=NULL WHERE operation_key=$1`,
      [request.operationKey]);
  } finally { await markerClient.end(); }
  const writesBefore = runtimeWriteCount;
  const evidenceRef = 'incident-2026-051';
  const evidenceDigest = createHash('sha256').update(evidenceRef).digest('hex');
  const reconciler = provider({ resolveCreateEvidence: async () => ({
    status: 'CREATED', operationKey: request.operationKey, targetIdentity: target.targetIdentity,
    databaseName: resourceRef, runtimeSecretRef,
  }) });

  const result = await reconciler.reconcileCreate(request, evidenceRef);

  assert.equal(result.status, 'CONFIRMED');
  if (result.status !== 'CONFIRMED') assert.fail('expected verified evidence');
  assert.deepEqual({ resourceRef: result.resourceRef, ownership: result.ownership, runtimeSecretRef: result.runtimeSecretRef,
    evidenceDigest: result.evidenceDigest, databaseIdentity: result.proof?.databaseIdentity }, {
    resourceRef, ownership: 'CREATED_BY_JOB', runtimeSecretRef,
    evidenceDigest, databaseIdentity: target.targetIdentity,
  });
  assert.match(String(result.proof?.runtimeRole), /^tf_u_/);
  assert.equal(runtimeWriteCount, writesBefore, 'evidence reconciliation cannot mint or rewrite a runtime secret');
  const verifyMarker = new Client(fixture.adminConfig(resourceRef));
  await verifyMarker.connect();
  let marker: { state: string; runtime_secret_ref: string | null }[];
  try {
    marker = (await verifyMarker.query<{ state: string; runtime_secret_ref: string | null }>(
      'SELECT state,runtime_secret_ref FROM foundation_private.provisioning_marker WHERE operation_key=$1', [request.operationKey])).rows;
  } finally { await verifyMarker.end(); }
  assert.deepEqual(marker, [{ state: 'PENDING', runtime_secret_ref: null }], 'verification leaves provider state untouched');
});

test('controlled evidence reconciliation records no-effect only when trusted evidence matches an absent database', async () => {
  resetTarget();
  const request = input();
  const evidenceRef = 'incident-2026-053';
  const beforeWrites = runtimeWriteCount;
  const reconciler = provider({ resolveCreateEvidence: async () => ({
    status: 'NO_EFFECT', operationKey: request.operationKey, targetIdentity: target.targetIdentity,
    databaseName: `tf_${createHash('sha256').update(`${request.workflowId}:p${request.planVersion}`).digest('hex').slice(0,32)}`,
  }) });

  const result = await reconciler.reconcileCreate(request, evidenceRef);

  assert.deepEqual(result, { status: 'FAILED_NO_EFFECT', evidenceDigest: createHash('sha256').update(evidenceRef).digest('hex') });
  assert.equal(runtimeWriteCount, beforeWrites);
  const mismatch = provider({ resolveCreateEvidence: async () => ({ status: 'NO_EFFECT', operationKey: 'wrong-operation',
    targetIdentity: target.targetIdentity, databaseName: `tf_${createHash('sha256').update(`${request.workflowId}:p${request.planVersion}`).digest('hex').slice(0,32)}` }) });
  assert.equal((await mismatch.reconcileCreate(request, evidenceRef)).status, 'UNKNOWN');
});

test('schema migration does not confirm or verify a conflicting version-one migration identity', async () => {
  resetTarget();
  const request = input();
  const adapter = provider();
  const created = await adapter.create(request);
  assert.equal(created.status, 'CONFIRMED');
  if (created.status !== 'CONFIRMED' || !created.resourceRef || !created.runtimeSecretRef) assert.fail('expected created database');
  fixture.trackDatabase(created.resourceRef);
  const client = new Client(fixture.adminConfig(created.resourceRef));
  try {
    await client.connect();
    await client.query("INSERT INTO foundation_private.schema_version(version,migration_id) VALUES(1,'other-migration')");
  } finally { await client.end(); }

  const migrationInput = { ...request,migrationPolicyId:'tenant-schema-v1' };
  assert.equal((await adapter.applyApprovedMigrations(migrationInput)).status, 'FAILED_NO_EFFECT');
  assert.equal((await adapter.verify(migrationInput)).status, 'FAILED_NO_EFFECT');
  const verifyClient = new Client(fixture.adminConfig(created.resourceRef));
  try {
    await verifyClient.connect();
    const persisted = await verifyClient.query<{ migration_id:string }>(
      'SELECT migration_id FROM foundation_private.schema_version WHERE version=1');
    assert.deepEqual(persisted.rows,[{migration_id:'other-migration'}]);
  } finally { await verifyClient.end(); }
});

test('an existing database without this operation marker remains UNKNOWN and is never adopted by name', async () => {
  resetTarget();
  const request = input();
  const databaseName = `tf_${createHash('sha256').update(`${request.workflowId}:p${request.planVersion}`).digest('hex').slice(0, 32)}`;
  fixture.trackDatabase(databaseName);
  await fixture.admin.query(`CREATE DATABASE "${databaseName}"`);
  const adapter = provider();
  assert.equal((await adapter.create(request)).status, 'UNKNOWN');
  assert.equal((await adapter.lookup(request)).status, 'UNKNOWN');
  const remains = await fixture.admin.query<{ exists: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1) AS exists', [databaseName]);
  assert.equal(remains.rows[0]?.exists, true);
  assert.equal(Object.hasOwn(adapter, 'delete'), false);
});

test('a lost CREATE DATABASE response after server execution becomes UNKNOWN and does not issue a second CREATE', async () => {
  resetTarget();
  const request = input();
  const databaseName = `tf_${createHash('sha256').update(`${request.workflowId}:p${request.planVersion}`).digest('hex').slice(0, 32)}`;
  fixture.trackDatabase(databaseName);
  const proxy = await createPgResponseLossProxy(fixture.host, 'CREATE DATABASE');
  target = { ...target, host: '127.0.0.1', port: proxy.port };
  try {
    const adapter = provider();
    assert.equal((await adapter.create(request)).status, 'UNKNOWN');
    assert.equal(proxy.state.createQueries, 1);
    assert.equal(proxy.state.responseDropped, true);
    assert.equal((await adapter.create(request)).status, 'UNKNOWN');
    assert.equal((await adapter.lookup(request)).status, 'UNKNOWN');
    assert.equal(proxy.state.createQueries, 1);
    const exists = await fixture.admin.query<{ present: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1) AS present', [databaseName]);
    assert.equal(exists.rows[0]?.present, true);
    assert.equal(Object.hasOwn(adapter, 'drop'), false);
  } finally { await proxy.close(); }
});

test('a PENDING marker with an existing runtime role stays UNKNOWN without automatic retry', async () => {
  resetTarget();
  const request=input();
  let credentialWrites=0;
  const adapter=provider({writeRuntimeCredential:async()=>{
    credentialWrites++;
    throw new Error('runtime credential publication outcome is unknown');
  }});
  assert.equal((await adapter.create(request)).status,'UNKNOWN');
  const digest=createHash('sha256').update(`${request.workflowId}:p${request.planVersion}`).digest('hex');
  const databaseName=`tf_${digest.slice(0,32)}`;
  const roleName=`tf_u_${digest.slice(0,24)}`;
  fixture.trackDatabase(databaseName);
  const client=new Client(fixture.adminConfig(databaseName));
  try{
    await client.connect();
    const marker=await client.query<{state:string;runtime_secret_ref:string|null}>(`SELECT state,runtime_secret_ref
      FROM foundation_private.provisioning_marker WHERE operation_key=$1`,[request.operationKey]);
    assert.deepEqual(marker.rows,[{state:'PENDING',runtime_secret_ref:null}]);
  }finally{await client.end();}
  assert.equal((await fixture.admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[roleName])).rowCount,1,
    'the first attempt created the deterministic runtime role before credential publication failed');

  assert.equal((await adapter.create(request)).status,'UNKNOWN');
  assert.equal((await adapter.lookup(request)).status,'UNKNOWN');
  assert.equal(credentialWrites,1,'the ambiguous operation is not automatically repeated');
  assert.equal((await fixture.admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[databaseName])).rowCount,1,
    'unknown external state remains for explicit reconciliation; provider exposes no automatic drop');
  assert.equal(Object.hasOwn(adapter,'drop'),false);
});

test('lost MIGRATE, ADOPT and VERIFY responses are visible and safe to retry at their provider boundaries', async () => {
  resetTarget();
  const request = input();
  const adapter = provider();
  const writesBefore = runtimeWriteCount;
  const created = await adapter.create(request);
  assert.equal(created.status, 'CONFIRMED');
  assert.ok(created.resourceRef);
  assert.ok(created.runtimeSecretRef);
  fixture.trackDatabase(created.resourceRef!);

  const migration = { ...request, operationKey: `provision:${request.workflowId}:p1:migrate:a1`, migrationPolicyId: 'tenant-schema-v1' };
  const migrationProxy = await createPgResponseLossProxy(fixture.host, 'COMMIT');
  target = { ...target, host: '127.0.0.1', port: migrationProxy.port };
  try {
    assert.equal((await adapter.applyApprovedMigrations(migration)).status, 'UNKNOWN', 'lost COMMIT response must remain visible as UNKNOWN');
    assert.equal(migrationProxy.state.responseDropped, true);
    assert.equal((await adapter.applyApprovedMigrations(migration)).status, 'CONFIRMED', 'retry of the pinned migration must reconcile idempotently');
  } finally {
    await migrationProxy.close();
    target = { ...target, host: fixture.host, port: fixture.port };
  }

  target = { kind: 'ADOPT_EXISTING', host: fixture.host, port: fixture.port, adminDatabase: 'foundation_test',
    adminSecretRef: adminRef, targetIdentity: 'profile-identity-a', databaseName: created.resourceRef!, runtimeSecretRef: created.runtimeSecretRef! };
  const adoptProxy = await createPgResponseLossProxy(fixture.host, 'SELECT');
  target = { ...target, host: '127.0.0.1', port: adoptProxy.port };
  try {
    const adoption = { ...request, operationKey: `provision:${request.workflowId}:p1:adopt:a1` };
    const firstAdoption = await adapter.adopt(adoption);
    assert.equal(adoptProxy.state.responseDropped, true, 'proxy must drop a SELECT response before checking provider behavior');
    assert.equal(firstAdoption.status, 'FAILED_NO_EFFECT', 'lost read-only adoption proof must fail visibly without mutating the database');
    assert.equal((await adapter.adopt(adoption)).status, 'CONFIRMED', 'read-only adoption can be retried after the transport recovers');
  } finally {
    await adoptProxy.close();
    target = { ...target, host: fixture.host, port: fixture.port };
  }

  const verificationProxy = await createPgResponseLossProxy(fixture.host, 'SELECT');
  target = { ...target, host: '127.0.0.1', port: verificationProxy.port };
  try {
    const verification = { ...request, operationKey: `provision:${request.workflowId}:p1:verify:a1`, migrationPolicyId: 'tenant-schema-v1' };
    assert.equal((await adapter.verify(verification)).status, 'FAILED_NO_EFFECT', 'lost verification read must not be reported as success');
    assert.equal(verificationProxy.state.responseDropped, true);
    assert.equal((await adapter.verify(verification)).status, 'CONFIRMED', 'verification can be safely repeated after a read transport failure');
  } finally {
    await verificationProxy.close();
    target = { ...target, host: fixture.host, port: fixture.port };
  }

  assert.equal(runtimeWriteCount, writesBefore + 1, 'reconciliation and read-only retries must not rotate runtime credentials');
  const version = new Client({ host: fixture.host, port: fixture.port, database: created.resourceRef!, user: 'postgres', password: 'fixture-only' });
  await version.connect();
  try {
    assert.deepEqual((await version.query('SELECT version,migration_id FROM foundation_private.schema_version')).rows,
      [{ version: 1, migration_id: 'tenant-schema-v1' }]);
  } finally { await version.end(); }
});

test('ADOPT validates an existing identity and runtime role without creating, dropping, rotating, or changing identity metadata', async () => {
  resetTarget();
  const databaseName = `tf_${randomUUID().replaceAll('-', '')}`;
  fixture.trackDatabase(databaseName);
  await fixture.admin.query(`CREATE DATABASE "${databaseName}"`);
  const identity = 'adopted-identity';
  const runtimeUser = `tf_u_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  const runtimePassword = `pw-${randomUUID()}`;
  await fixture.admin.query(`CREATE ROLE "${runtimeUser}" LOGIN PASSWORD '${runtimePassword}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
  await fixture.admin.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${runtimeUser}"`);
  const targetClient = new Client(fixture.adminConfig(databaseName));
  try {
    await targetClient.connect();
    await targetClient.query('CREATE SCHEMA foundation_private');
    await targetClient.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await targetClient.query('REVOKE ALL ON SCHEMA foundation_private FROM PUBLIC');
    await targetClient.query('CREATE TABLE foundation_private.tenant_identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),target_identity text NOT NULL)');
    await targetClient.query('INSERT INTO foundation_private.tenant_identity(singleton,target_identity) VALUES(true,$1)', [identity]);
  } finally { await targetClient.end(); }
  const secretRef = 'adopted-runtime-ref';
  runtimeSecrets.set(secretRef, { username: runtimeUser, password: runtimePassword });
  target = { kind: 'ADOPT_EXISTING', host: fixture.host, port: fixture.port, adminDatabase: 'foundation_test',
    adminSecretRef: adminRef, targetIdentity: identity, databaseName, runtimeSecretRef: secretRef };
  const writesBefore = runtimeWriteCount;
  const adapter = provider();
  const adopted = await adapter.adopt(input());
  assert.equal(adopted.status, 'CONFIRMED');
  assert.equal(adopted.ownership, 'ADOPTED_EXTERNAL');
  assert.equal(adopted.runtimeSecretRef, secretRef);
  assert.equal(runtimeWriteCount, writesBefore);
  const migrationInput = { ...input(), migrationPolicyId: 'tenant-schema-v1' };
  assert.equal((await adapter.applyApprovedMigrations(migrationInput)).status, 'CONFIRMED');
  assert.equal((await adapter.applyApprovedMigrations(migrationInput)).status, 'CONFIRMED');
  assert.equal((await adapter.verify(migrationInput)).status, 'CONFIRMED');
  assert.equal(runtimeWriteCount, writesBefore);
  const check = await targetClientCheck(databaseName);
  assert.equal(check.identity, identity);
  assert.equal(check.markerTable, null);
  assert.equal(check.schemaVersion, 1);
  assert.equal((await adapter.applyApprovedMigrations({ ...input(), migrationPolicyId: 'drop-everything' })).status, 'FAILED_NO_EFFECT');
  assert.equal(runtimeWriteCount, writesBefore);
});

test('missing profiles, credential failures, connection timeout, identity mismatch, and unsupported schema policy fail closed', async () => {
  resetTarget();
  const request = input();
  assert.equal((await provider({ resolveTarget: async () => null }).create(request)).status, 'FAILED_NO_EFFECT');
  assert.equal((await provider({ resolveCredential: async () => null }).create(request)).status, 'FAILED_NO_EFFECT');
  const unreachable = provider({ resolveTarget: async () => ({ ...target, host: '192.0.2.1' }), connectionTimeoutMs: 100 });
  assert.equal((await unreachable.create(request)).status, 'FAILED_NO_EFFECT');

  const databaseName = `tf_${randomUUID().replaceAll('-', '')}`;
  fixture.trackDatabase(databaseName);
  await fixture.admin.query(`CREATE DATABASE "${databaseName}"`);
  const runtimeUser = `tf_u_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  const runtimePassword = `pw-${randomUUID()}`;
  await fixture.admin.query(`CREATE ROLE "${runtimeUser}" LOGIN PASSWORD '${runtimePassword}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
  await fixture.admin.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${runtimeUser}"`);
  const targetClient = new Client(fixture.adminConfig(databaseName));
  try {
    await targetClient.connect();
    await targetClient.query('CREATE SCHEMA foundation_private');
    await targetClient.query('CREATE TABLE foundation_private.tenant_identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),target_identity text NOT NULL)');
    await targetClient.query("INSERT INTO foundation_private.tenant_identity(singleton,target_identity) VALUES(true,'different-identity')");
  } finally { await targetClient.end(); }
  runtimeSecrets.set('wrong-identity-runtime', { username: runtimeUser, password: runtimePassword });
  target = { kind: 'ADOPT_EXISTING', host: fixture.host, port: fixture.port, adminDatabase: 'foundation_test',
    adminSecretRef: adminRef, targetIdentity: 'expected-identity', databaseName, runtimeSecretRef: 'wrong-identity-runtime' };
  const adapter = provider();
  assert.equal((await adapter.adopt(input())).status, 'FAILED_NO_EFFECT');
  assert.equal((await adapter.applyApprovedMigrations({ ...input(), migrationPolicyId: 'unapproved-policy' })).status, 'FAILED_NO_EFFECT');
  const unchanged = await targetClientCheck(databaseName);
  assert.equal(unchanged.identity, 'different-identity');
  assert.equal(unchanged.schemaVersion, null);

  const privilegedDatabase = `tf_${randomUUID().replaceAll('-', '')}`;
  fixture.trackDatabase(privilegedDatabase);
  await fixture.admin.query(`CREATE DATABASE "${privilegedDatabase}"`);
  const privilegedUser = `tf_u_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  const privilegedPassword = `pw-${randomUUID()}`;
  await fixture.admin.query(`CREATE ROLE "${privilegedUser}" LOGIN PASSWORD '${privilegedPassword}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
  await fixture.admin.query(`REVOKE CONNECT ON DATABASE "${privilegedDatabase}" FROM PUBLIC`);
  await fixture.admin.query(`GRANT CONNECT ON DATABASE "${privilegedDatabase}" TO "${privilegedUser}"`);
  await fixture.admin.query(`GRANT pg_read_all_data TO "${privilegedUser}"`);
  const privilegedClient = new Client(fixture.adminConfig(privilegedDatabase));
  try {
    await privilegedClient.connect();
    await privilegedClient.query('CREATE SCHEMA foundation_private');
    await privilegedClient.query('CREATE TABLE foundation_private.tenant_identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),target_identity text NOT NULL)');
    await privilegedClient.query("INSERT INTO foundation_private.tenant_identity(singleton,target_identity) VALUES(true,'privileged-identity')");
    await privilegedClient.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  } finally { await privilegedClient.end(); }
  runtimeSecrets.set('privileged-runtime-ref', { username: privilegedUser, password: privilegedPassword });
  target = { kind: 'ADOPT_EXISTING', host: fixture.host, port: fixture.port, adminDatabase: 'foundation_test',
    adminSecretRef: adminRef, targetIdentity: 'privileged-identity', databaseName: privilegedDatabase, runtimeSecretRef: 'privileged-runtime-ref' };
  assert.equal((await adapter.adopt(input())).status, 'FAILED_NO_EFFECT');
});

test('ADOPT rejects runtime privileges inherited from custom parent roles', async () => {
  resetTarget();
  const databaseName = `tf_${randomUUID().replaceAll('-', '')}`;
  fixture.trackDatabase(databaseName);
  const parentRole = `tf_g_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  const runtimeUser = `tf_u_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  const runtimePassword = `pw-${randomUUID()}`;
  await fixture.admin.query(`CREATE DATABASE "${databaseName}"`);
  await fixture.admin.query(`CREATE ROLE "${parentRole}" NOLOGIN`);
  await fixture.admin.query(`CREATE ROLE "${runtimeUser}" LOGIN PASSWORD '${runtimePassword}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT`);
  await fixture.admin.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${runtimeUser}"`);
  await fixture.admin.query(`GRANT "${parentRole}" TO "${runtimeUser}"`);

  const database = new Client(fixture.adminConfig(databaseName));
  try {
    await database.connect();
    await database.query('CREATE SCHEMA foundation_private');
    await database.query('CREATE TABLE foundation_private.tenant_identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),target_identity text NOT NULL)');
    await database.query("INSERT INTO foundation_private.tenant_identity(singleton,target_identity) VALUES(true,'inherited-identity')");
    await database.query('CREATE TABLE foundation_private.inherited_secret(value text NOT NULL)');
    await database.query(`GRANT USAGE ON SCHEMA foundation_private TO "${parentRole}"`);
    await database.query(`ALTER TABLE foundation_private.inherited_secret OWNER TO "${parentRole}"`);
    await database.query('REVOKE ALL ON foundation_private.inherited_secret FROM PUBLIC');
    await database.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  } finally { await database.end(); }

  const runtime = new Client({ ...fixture.adminConfig(databaseName), user: runtimeUser, password: runtimePassword });
  try {
    await runtime.connect();
    assert.equal((await runtime.query('SELECT count(*)::int AS count FROM foundation_private.inherited_secret')).rows[0]?.count, 0,
      'fixture must prove the parent membership grants effective table ownership privileges');
  } finally { await runtime.end(); }

  runtimeSecrets.set('inherited-runtime-ref', { username: runtimeUser, password: runtimePassword });
  target = { kind: 'ADOPT_EXISTING', host: fixture.host, port: fixture.port, adminDatabase: 'foundation_test',
    adminSecretRef: adminRef, targetIdentity: 'inherited-identity', databaseName, runtimeSecretRef: 'inherited-runtime-ref' };
  assert.equal((await provider().adopt(input())).status, 'FAILED_NO_EFFECT');
});

async function targetClientCheck(databaseName: string): Promise<{ identity: string | null; markerTable: string | null; schemaVersion: number | null }> {
  const client = new Client(fixture.adminConfig(databaseName));
  try {
    await client.connect();
    const metadata = await client.query<{ present: string | null }>("SELECT to_regclass('foundation_private.tenant_identity')::text AS present");
    if (!metadata.rows[0]?.present) return { identity: null, markerTable: null, schemaVersion: null };
    const identity = await client.query<{ identity: string }>('SELECT target_identity AS identity FROM foundation_private.tenant_identity WHERE singleton=true');
    const marker = await client.query<{ present: string | null }>("SELECT to_regclass('foundation_private.provisioning_marker')::text AS present");
    const versionTable = await client.query<{ present: string | null }>("SELECT to_regclass('foundation_private.schema_version')::text AS present");
    const version = versionTable.rows[0]?.present
      ? (await client.query<{ version: number | null }>('SELECT max(version)::int AS version FROM foundation_private.schema_version')).rows[0]?.version ?? null
      : null;
    return { identity: identity.rows[0]?.identity ?? null, markerTable: marker.rows[0]?.present ?? null, schemaVersion: version };
  } finally { await client.end(); }
}

async function createPgResponseLossProxy(upstreamHost: string, commandTag: string): Promise<{
  readonly port: number;
  readonly state: { createQueries: number; matchingResponses: number; responseDropped: boolean };
  close(): Promise<void>;
}> {
  const state = { createQueries: 0, matchingResponses: 0, responseDropped: false };
  const server = createServer(client => {
    const upstream = createConnection(upstreamHost);
    let frontend = Buffer.alloc(0);
    let backend = Buffer.alloc(0);
    client.on('data', chunk => {
      frontend = Buffer.concat([frontend, chunk]);
      while (frontend.length >= 4) {
        const initialPacket = frontend[0] === 0;
        const length = frontend.readInt32BE(initialPacket ? 0 : 1);
        const total = initialPacket ? length : length + 1;
        if (frontend.length < total) break;
        if (!initialPacket && frontend[0] === 81) {
          const sql = frontend.subarray(5, total - 1).toString('utf8');
          if (/^\s*CREATE\s+DATABASE\b/i.test(sql)) state.createQueries++;
        }
        frontend = frontend.subarray(total);
      }
      upstream.write(chunk);
    });
    upstream.on('data', chunk => {
      backend = Buffer.concat([backend, chunk]);
      let shouldDrop = false;
      while (backend.length >= 5) {
        const length = backend.readInt32BE(1);
        const total = length + 1;
        if (backend.length < total) break;
        if (backend[0] === 67) {
          const tag = backend.subarray(5, total).toString('utf8').split('\0', 1)[0];
          // PostgreSQL appends a row count to SELECT CommandComplete tags (for example, "SELECT 1").
          const matchesCommand = tag === commandTag || (commandTag === 'SELECT' && typeof tag === 'string' && /^SELECT \d+$/.test(tag));
          if (matchesCommand) {
            state.matchingResponses++;
            if (!state.responseDropped) {
              state.responseDropped = true;
              shouldDrop = true;
              break;
            }
          }
        }
        backend = backend.subarray(total);
      }
      if (shouldDrop) { client.destroy(); upstream.destroy(); }
      else client.write(chunk);
    });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_PROXY_ADDRESS_MISSING');
  return { port: address.port, state, async close() { await new Promise<void>(resolve => server.close(() => resolve())); } };
}

function createConnection(host: string) {
  return connect({ host, port: fixture.port });
}
