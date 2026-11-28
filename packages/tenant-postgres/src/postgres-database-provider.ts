import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';
import type { ClientConfig, QueryResultRow } from 'pg';
import type {
  ProvisioningProviderInput,
  ProvisioningProviderOutcome,
  ProvisioningEvidenceOutcome,
  ProvisioningResourceProvider,
  ProvisioningTargetKind,
  ProvisioningExecutionLease,
} from '@ts-foundation/tenant-core';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MIGRATION_POLICY = 'tenant-schema-v1';
const SCHEMA_VERSION = 1;
const PRIVATE_SCHEMA = 'foundation_private';
const MARKER_TABLE = `${PRIVATE_SCHEMA}.provisioning_marker`;
const VERSION_TABLE = `${PRIVATE_SCHEMA}.schema_version`;

export type PgProvisioningCredentialPurpose = 'ADMIN' | 'RUNTIME';

export interface PgProvisioningTarget {
  readonly kind: ProvisioningTargetKind;
  readonly host: string;
  readonly port?: number;
  readonly adminDatabase: string;
  readonly adminSecretRef: string;
  /** Stable host-owned identity for this target profile; never a connection string. */
  readonly targetIdentity: string;
  /** Required for ADOPT_EXISTING. CREATE_NEW derives its database name from the workflow. */
  readonly databaseName?: string;
  /** Existing runtime binding for ADOPT_EXISTING; CREATE_NEW writes a new opaque ref. */
  readonly runtimeSecretRef?: string;
  readonly ssl?: boolean;
}

export interface PgProvisioningCredential {
  readonly username: string;
  readonly password: string;
}

export interface PgRuntimeCredentialWrite {
  readonly operationKey: string;
  readonly targetRef: string;
  readonly databaseName: string;
  readonly username: string;
  readonly password: string;
}

export interface PgRuntimeCredentialReceipt {
  readonly secretRef: string;
  readonly receiptRef?: string | null;
}

export type PgProvisioningCreateEvidence = {
  readonly status: 'CREATED' | 'NO_EFFECT' | 'UNKNOWN';
  readonly operationKey: string;
  readonly targetIdentity: string;
  readonly databaseName: string;
  readonly runtimeSecretRef?: string;
};

export interface PgTenantDatabaseProviderOptions {
  /** Revalidates the persisted worker lease immediately before provider-side effects. */
  readonly assertExecutionLease: (lease: ProvisioningExecutionLease) => Promise<boolean>;
  readonly resolveTarget: (targetRef: string) => Promise<PgProvisioningTarget | null>;
  readonly resolveCredential: (secretRef: string, purpose: PgProvisioningCredentialPurpose) => Promise<PgProvisioningCredential | null>;
  readonly writeRuntimeCredential: (request: PgRuntimeCredentialWrite) => Promise<PgRuntimeCredentialReceipt>;
  /** Trusted host audit resolver. Returned facts must be independently verifiable for the exact operation. */
  readonly resolveCreateEvidence?: (input: ProvisioningProviderInput, evidenceRef: string) => Promise<PgProvisioningCreateEvidence>;
  readonly connectionTimeoutMs?: number;
}

interface MarkerRow extends QueryResultRow {
  operation_key: string;
  target_ref: string;
  target_identity: string;
  role_name: string;
  state: 'PENDING' | 'CONFIRMED';
  runtime_secret_ref: string | null;
  receipt_ref: string | null;
}

/** PostgreSQL adapter with no delete/drop surface. Secret material is call-local only. */
export class PgTenantDatabaseProvider implements ProvisioningResourceProvider {
  constructor(private readonly options: PgTenantDatabaseProviderOptions) {
    if (!options || typeof options.assertExecutionLease !== 'function') throw new TypeError('assertExecutionLease is required');
  }

  async create(input: ProvisioningProviderInput): Promise<ProvisioningProviderOutcome> {
    if (!validInput(input)) return failed();
    if (!(await this.hasCurrentLease(input))) return failed();
    const target = await this.target(input.targetRef, 'CREATE_NEW');
    if (!target) return failed();
    const admin = await this.credential(target.adminSecretRef, 'ADMIN');
    if (!admin) return failed();
    const databaseName = createdDatabaseName(input.workflowId, input.planVersion);
    const roleName = runtimeRoleName(input.workflowId, input.planVersion);
    const control = clientConfig(target, admin, target.adminDatabase, this.options.connectionTimeoutMs);
    if (!(await passwordParameterLoggingDisabled(control))) return failed();
    let createIssued = false;
    const exists = await withClient(control, async client => {
      const result = await client.query<{ exists: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname=$1) AS exists', [databaseName]);
      if (result.rows[0]?.exists) return true;
      if (!(await this.hasCurrentLease(input))) return null;
      createIssued = true;
      try {
        // CREATE DATABASE is intentionally issued on an autocommit connection.
        await client.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
        return false;
      } catch (error) {
        if (pgCode(error) === '42P04') return true;
        throw error;
      }
    }).catch(() => null);
    if (exists === null) return createIssued ? unknown() : failed();
    if (exists) return this.lookup(input);
    // CREATE DATABASE is irreversible here; if the lease expired while it ran,
    // preserve the database as UNKNOWN and leave reconciliation to an operator.
    if (!(await this.hasCurrentLease(input))) return unknown();

    try {
      const targetClient = clientConfig(target, admin, databaseName, this.options.connectionTimeoutMs);
      const marker = await withClient(targetClient, async client => {
        await createPrivateMetadata(client);
        await client.query(`INSERT INTO ${PRIVATE_SCHEMA}.tenant_identity(singleton,target_identity) VALUES(true,$1)`, [target.targetIdentity]);
        await client.query(`INSERT INTO ${MARKER_TABLE}(operation_key,target_ref,target_identity,role_name,state)
          VALUES($1,$2,$3,$4,'PENDING')`, [input.operationKey, input.targetRef, target.targetIdentity, roleName]);
      });
      void marker;
      if (!(await this.hasCurrentLease(input))) return unknown();
      const runtimePassword = randomBytes(32).toString('base64url');
      const roleCreated = await createRuntimeRole(control, roleName, runtimePassword);
      if (!roleCreated) return unknown();
      if (!(await this.hasCurrentLease(input))) return unknown();
      await withClient(control, async client => {
        await client.query(`REVOKE ALL ON DATABASE ${quoteIdentifier(databaseName)} FROM PUBLIC`);
        await client.query(`GRANT CONNECT ON DATABASE ${quoteIdentifier(databaseName)} TO ${quoteIdentifier(roleName)}`);
      });
      if (!(await this.hasCurrentLease(input))) return unknown();
      await withClient(targetClient, client => client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC'));
      if (!(await this.hasCurrentLease(input))) return unknown();
      const receipt = await this.options.writeRuntimeCredential({
        operationKey: input.operationKey, targetRef: input.targetRef, databaseName, username: roleName, password: runtimePassword,
      });
      if (!isIdentifier(receipt?.secretRef) || receipt.receiptRef != null && !isIdentifier(receipt.receiptRef)) return unknown();
      if (!(await this.hasCurrentLease(input))) return unknown();
      await withClient(targetClient, async client => {
        await client.query(`UPDATE ${MARKER_TABLE} SET state='CONFIRMED',runtime_secret_ref=$2,receipt_ref=$3 WHERE operation_key=$1`,
          [input.operationKey, receipt.secretRef, receipt.receiptRef ?? null]);
      });
      return confirmed(databaseName, 'CREATED_BY_JOB', receipt.secretRef, receipt.receiptRef ?? null, {
        databaseIdentity: target.targetIdentity, schemaVersion: 0,
      });
    } catch {
      return unknown();
    }
  }

  async lookup(input: ProvisioningProviderInput): Promise<ProvisioningProviderOutcome> {
    if (!validInput(input)) return unknown();
    if (!(await this.hasCurrentLease(input))) return unknown();
    const target = await this.target(input.targetRef, 'CREATE_NEW');
    if (!target) return unknown();
    const admin = await this.credential(target.adminSecretRef, 'ADMIN');
    if (!admin) return unknown();
    const databaseName = createdDatabaseName(input.workflowId, input.planVersion);
    try {
      const exists = await withClient(clientConfig(target, admin, target.adminDatabase, this.options.connectionTimeoutMs), async client => {
        const result = await client.query<{ exists: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname=$1) AS exists', [databaseName]);
        return result.rows[0]?.exists === true;
      });
      if (!exists) return failed();
      const row = await withClient(clientConfig(target, admin, databaseName, this.options.connectionTimeoutMs), async client => {
        const table = await client.query<{ present: string | null }>("SELECT to_regclass('foundation_private.provisioning_marker') AS present");
        if (!table.rows[0]?.present) return null;
        const result = await client.query<MarkerRow>(`SELECT operation_key,target_ref,target_identity,role_name,state,runtime_secret_ref,receipt_ref
          FROM ${MARKER_TABLE} WHERE operation_key=$1`, [input.operationKey]);
        return result.rows[0] ?? null;
      });
      if (!row || row.target_ref !== input.targetRef || row.target_identity !== target.targetIdentity
        || row.role_name !== runtimeRoleName(input.workflowId, input.planVersion)
        || row.state !== 'CONFIRMED' || !isIdentifier(row.runtime_secret_ref)) return unknown();
      return confirmed(databaseName, 'CREATED_BY_JOB', row.runtime_secret_ref, row.receipt_ref, { databaseIdentity: row.target_identity });
    } catch {
      return unknown();
    }
  }

  async reconcileCreate(input: ProvisioningProviderInput, evidenceRef: string): Promise<ProvisioningEvidenceOutcome> {
    if (!validInput(input) || !isOpaqueEvidenceReference(evidenceRef) || !this.options.resolveCreateEvidence
      || !(await this.hasCurrentLease(input))) return { status: 'UNKNOWN' };
    const target = await this.target(input.targetRef, 'CREATE_NEW');
    if (!target) return { status: 'UNKNOWN' };
    const admin = await this.credential(target.adminSecretRef, 'ADMIN');
    if (!admin) return { status: 'UNKNOWN' };
    const databaseName = createdDatabaseName(input.workflowId, input.planVersion);
    const evidenceDigest = digest(evidenceRef);
    try {
      const evidence: unknown = await this.options.resolveCreateEvidence(input, evidenceRef);
      if (!(await this.hasCurrentLease(input)) || !matchesCreateEvidence(evidence, input, target, databaseName)) {
        return { status: 'UNKNOWN' };
      }
      if (evidence.status === 'NO_EFFECT') {
        const exists = await withClient(clientConfig(target, admin, target.adminDatabase, this.options.connectionTimeoutMs), async client => {
          const result = await client.query<{ exists: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname=$1) AS exists', [databaseName]);
          return result.rows[0]?.exists === true;
        });
        if (exists || !(await this.hasCurrentLease(input))) return { status: 'UNKNOWN', evidenceDigest };
        return { status: 'FAILED_NO_EFFECT', evidenceDigest };
      }
      if (evidence.status !== 'CREATED' || !evidence.runtimeSecretRef) return { status: 'UNKNOWN', evidenceDigest };
      const runtime = await this.credential(evidence.runtimeSecretRef, 'RUNTIME');
      if (!runtime) return { status: 'UNKNOWN', evidenceDigest };
      const confirmedEvidence = await withClient(clientConfig(target, admin, databaseName, this.options.connectionTimeoutMs), async client => {
        const marker = await client.query<MarkerRow>(`SELECT operation_key,target_ref,target_identity,role_name,state,runtime_secret_ref,receipt_ref
          FROM ${MARKER_TABLE} WHERE operation_key=$1`, [input.operationKey]);
        const row = marker.rows[0];
        if (!row || row.target_ref !== input.targetRef || row.target_identity !== target.targetIdentity
          || row.role_name !== runtimeRoleName(input.workflowId, input.planVersion)
          || !['PENDING', 'CONFIRMED'].includes(row.state)
          || row.runtime_secret_ref !== null && row.runtime_secret_ref !== evidence.runtimeSecretRef) return null;
        const proof = await this.verifyConnection(target, databaseName, admin, runtime, evidence.runtimeSecretRef!);
        return proof ? { row, proof } : null;
      });
      if (!confirmedEvidence || !(await this.hasCurrentLease(input))) return { status: 'UNKNOWN', evidenceDigest };
      return { status: 'CONFIRMED', resourceRef: databaseName, ownership: 'CREATED_BY_JOB',
        runtimeSecretRef: evidence.runtimeSecretRef, evidenceDigest,
        proof: { databaseIdentity: target.targetIdentity, runtimeRole: confirmedEvidence.proof.runtimeRole, evidenceDigest } };
    } catch { return { status: 'UNKNOWN', evidenceDigest }; }
  }

  async adopt(input: ProvisioningProviderInput): Promise<ProvisioningProviderOutcome> {
    if (!validInput(input)) return failed();
    if (!(await this.hasCurrentLease(input))) return failed();
    const target = await this.target(input.targetRef, 'ADOPT_EXISTING');
    if (!target || !target.databaseName || !isDatabaseName(target.databaseName) || !target.runtimeSecretRef) return failed();
    const admin = await this.credential(target.adminSecretRef, 'ADMIN');
    const runtime = await this.credential(target.runtimeSecretRef, 'RUNTIME');
    if (!admin || !runtime) return failed();
    try {
      const exists = await withClient(clientConfig(target, admin, target.adminDatabase, this.options.connectionTimeoutMs), async client => {
        const result = await client.query<{ exists: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname=$1) AS exists', [target.databaseName]);
        return result.rows[0]?.exists === true;
      });
      if (!exists) return failed();
      const proof = await this.verifyConnection(target, target.databaseName, admin, runtime, target.runtimeSecretRef);
      if (!proof) return failed();
      return confirmed(target.databaseName, 'ADOPTED_EXTERNAL', target.runtimeSecretRef, null, {
        databaseIdentity: target.targetIdentity, runtimeRole: proof.runtimeRole,
      });
    } catch {
      return failed();
    }
  }

  async applyApprovedMigrations(input: ProvisioningProviderInput & { readonly migrationPolicyId: string }): Promise<ProvisioningProviderOutcome> {
    if (!validInput(input) || input.migrationPolicyId !== MIGRATION_POLICY) return failed();
    if (!(await this.hasCurrentLease(input))) return failed();
    const target = await this.target(input.targetRef);
    if (!target) return failed();
    const admin = await this.credential(target.adminSecretRef, 'ADMIN');
    if (!admin) return failed();
    const databaseName = target.kind === 'CREATE_NEW' ? createdDatabaseName(input.workflowId, input.planVersion) : target.databaseName;
    if (!databaseName || !isDatabaseName(databaseName)) return failed();
    try {
      const version = await withClient(clientConfig(target, admin, databaseName, this.options.connectionTimeoutMs), async client => {
        const metadata = await client.query<{ present: string | null }>("SELECT to_regclass('foundation_private.schema_version') AS present");
        if (!metadata.rows[0]?.present) return 0;
        const current = await client.query<{ version: number }>(`SELECT COALESCE(MAX(version),0)::int AS version FROM ${VERSION_TABLE}`);
        return current.rows[0]?.version ?? 0;
      });
      if (version > SCHEMA_VERSION) return failed();
      const accepted = await withClient(clientConfig(target, admin, databaseName, this.options.connectionTimeoutMs), async client => {
        await client.query('BEGIN');
        try {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`tenant-schema:${input.targetRef}`]);
          if (!(await this.hasCurrentLease(input))) {
            await client.query('ROLLBACK');
            return false;
          }
          await createMigrationMetadata(client);
          await client.query(`INSERT INTO ${VERSION_TABLE}(version,migration_id) VALUES(1,'tenant-schema-v1') ON CONFLICT DO NOTHING`);
          const applied = await client.query<{ migration_id: string }>(`SELECT migration_id FROM ${VERSION_TABLE} WHERE version=1`);
          if (applied.rows[0]?.migration_id !== 'tenant-schema-v1') {
            await client.query('ROLLBACK');
            return false;
          }
          await client.query('COMMIT');
          return true;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });
      if (!accepted) return failed();
      return { status: 'CONFIRMED', proof: { schemaVersion: SCHEMA_VERSION, migrationPolicy: MIGRATION_POLICY } };
    } catch {
      return unknown();
    }
  }

  async verify(input: ProvisioningProviderInput & { readonly migrationPolicyId: string }): Promise<ProvisioningProviderOutcome> {
    if (!validInput(input) || input.migrationPolicyId !== MIGRATION_POLICY) return failed();
    if (!(await this.hasCurrentLease(input))) return failed();
    const target = await this.target(input.targetRef);
    if (!target) return failed();
    const admin = await this.credential(target.adminSecretRef, 'ADMIN');
    const runtimeRef = target.kind === 'CREATE_NEW'
      ? await this.createdRuntimeSecretRef(target, admin, input)
      : target.runtimeSecretRef;
    const runtime = runtimeRef ? await this.credential(runtimeRef, 'RUNTIME') : null;
    const databaseName = target.kind === 'CREATE_NEW' ? createdDatabaseName(input.workflowId, input.planVersion) : target.databaseName;
    if (!admin || !runtime || !runtimeRef || !databaseName || !isDatabaseName(databaseName)) return failed();
    try {
      const schema = await withClient(clientConfig(target, admin, databaseName, this.options.connectionTimeoutMs), async client => {
        const result = await client.query<{ present: string | null }>("SELECT to_regclass('foundation_private.schema_version') AS present");
        if (!result.rows[0]?.present) return null;
        const current = await client.query<{ version: number; migration_id: string }>(`SELECT version,migration_id FROM ${VERSION_TABLE} ORDER BY version DESC LIMIT 1`);
        return current.rows[0] ?? null;
      });
      if (schema?.version !== SCHEMA_VERSION || schema.migration_id !== 'tenant-schema-v1') return failed();
      const proof = await this.verifyConnection(target, databaseName, admin, runtime, runtimeRef);
      if (!proof) return failed();
      return { status: 'CONFIRMED', proof: { schemaVersion: schema.version, runtimeRole: proof.runtimeRole } };
    } catch {
      return failed();
    }
  }

  private async createdRuntimeSecretRef(target: PgProvisioningTarget, admin: PgProvisioningCredential | null, input: ProvisioningProviderInput): Promise<string | null> {
    if (!admin) return null;
    try {
      const db = createdDatabaseName(input.workflowId, input.planVersion);
      return await withClient(clientConfig(target, admin, db, this.options.connectionTimeoutMs), async client => {
        const result = await client.query<{ runtime_secret_ref: string | null }>(`SELECT runtime_secret_ref FROM ${MARKER_TABLE}
          WHERE operation_key=$1 AND target_ref=$2 AND target_identity=$3 AND role_name=$4 AND state='CONFIRMED'`,
        [input.operationKey, input.targetRef, target.targetIdentity, runtimeRoleName(input.workflowId, input.planVersion)]);
        return result.rows[0]?.runtime_secret_ref ?? null;
      });
    } catch { return null; }
  }

  private async hasCurrentLease(input: ProvisioningProviderInput): Promise<boolean> {
    try { return await this.options.assertExecutionLease(input.lease) === true; }
    catch { return false; }
  }

  private async verifyConnection(
    target: PgProvisioningTarget,
    databaseName: string,
    admin: PgProvisioningCredential,
    runtime: PgProvisioningCredential,
    runtimeSecretRef: string,
  ): Promise<{ runtimeRole: string } | null> {
    const runtimeConfig = clientConfig(target, runtime, databaseName, this.options.connectionTimeoutMs);
    const runtimeIdentity = await withClient(runtimeConfig, async client => {
      const result = await client.query<{ database: string; role: string }>('SELECT current_database() AS database,current_user AS role');
      return result.rows[0];
    });
    if (!runtimeIdentity || runtimeIdentity.database !== databaseName || runtimeIdentity.role !== runtime.username) return null;
    const identityMatches = await withClient(clientConfig(target, admin, databaseName, this.options.connectionTimeoutMs), async client => {
      const result = await client.query<{ matches: boolean }>(`SELECT EXISTS (
        SELECT 1 FROM ${PRIVATE_SCHEMA}.tenant_identity WHERE singleton=true AND target_identity=$1
      ) AS matches`, [target.targetIdentity]);
      return result.rows[0]?.matches === true;
    });
    if (!identityMatches) return null;
    const security = await withClient(clientConfig(target, admin, target.adminDatabase, this.options.connectionTimeoutMs), async client => {
      const result = await client.query<{ eligible: boolean }>(`SELECT NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolcreatedb AND NOT r.rolcreaterole
        AND d.datdba<>r.oid AND NOT EXISTS (
          SELECT 1 FROM pg_roles parent
          WHERE parent.oid<>r.oid AND pg_has_role(r.oid,parent.oid,'MEMBER')
        ) AND has_database_privilege(r.oid,d.oid,'CONNECT')
        AND NOT has_database_privilege(r.oid,d.oid,'CREATE') AS eligible
        FROM pg_roles r CROSS JOIN pg_database d WHERE r.rolname=$1 AND d.datname=$2`, [runtime.username, databaseName]);
      return result.rows[0]?.eligible === true;
    });
    if (!security || !isIdentifier(runtimeSecretRef)) return null;
    const objectPrivileges = await withClient(clientConfig(target, admin, databaseName, this.options.connectionTimeoutMs), async client => {
      const result = await client.query<{ safe: boolean }>(`SELECT NOT has_schema_privilege($1,'public','CREATE')
        AND NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner
          WHERE r.rolname=$1 AND c.relkind IN ('r','v','m','S','f')) AS safe`, [runtime.username]);
      return result.rows[0]?.safe === true;
    });
    if (!objectPrivileges) return null;
    return { runtimeRole: runtimeIdentity.role };
  }

  private async target(targetRef: string, kind?: ProvisioningTargetKind): Promise<PgProvisioningTarget | null> {
    if (!isIdentifier(targetRef)) return null;
    try {
      const target = await this.options.resolveTarget(targetRef);
      if (!target || kind && target.kind !== kind || !target.host.trim() || !isDatabaseName(target.adminDatabase)
        || !isIdentifier(target.adminSecretRef) || !isIdentifier(target.targetIdentity)
        || target.port !== undefined && (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535)) return null;
      return target;
    } catch { return null; }
  }

  private async credential(secretRef: string, purpose: PgProvisioningCredentialPurpose): Promise<PgProvisioningCredential | null> {
    if (!isIdentifier(secretRef)) return null;
    try {
      const value = await this.options.resolveCredential(secretRef, purpose);
      if (!value || !isDatabaseName(value.username) || typeof value.password !== 'string' || value.password.length === 0) return null;
      return value;
    } catch { return null; }
  }
}

async function createPrivateMetadata(client: Client): Promise<void> {
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(PRIVATE_SCHEMA)}`);
  await client.query(`REVOKE ALL ON SCHEMA ${quoteIdentifier(PRIVATE_SCHEMA)} FROM PUBLIC`);
  await client.query(`CREATE TABLE IF NOT EXISTS ${MARKER_TABLE}(
    operation_key text PRIMARY KEY, target_ref text NOT NULL, target_identity text NOT NULL,
    role_name text NOT NULL, state text NOT NULL CHECK(state IN ('PENDING','CONFIRMED')),
    runtime_secret_ref text, receipt_ref text,
    CHECK ((state='PENDING' AND runtime_secret_ref IS NULL) OR (state='CONFIRMED' AND runtime_secret_ref IS NOT NULL))
  )`);
  await createMigrationMetadata(client);
  await client.query(`CREATE TABLE IF NOT EXISTS ${PRIVATE_SCHEMA}.tenant_identity(
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), target_identity text NOT NULL
  )`);
}

async function createMigrationMetadata(client: Client): Promise<void> {
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(PRIVATE_SCHEMA)}`);
  await client.query(`REVOKE ALL ON SCHEMA ${quoteIdentifier(PRIVATE_SCHEMA)} FROM PUBLIC`);
  await client.query(`CREATE TABLE IF NOT EXISTS ${VERSION_TABLE}(
    version integer PRIMARY KEY CHECK(version > 0), migration_id text NOT NULL UNIQUE,
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`);
}

async function passwordParameterLoggingDisabled(config: ClientConfig): Promise<boolean> {
  try {
    return await withClient(config, async client => {
      // 仅调整这一条短连接，避免受宿主默认参数日志级别影响。
      await client.query('SET log_parameter_max_length=0');
      await client.query('SET log_parameter_max_length_on_error=0');
      const result = await client.query<{ regular: string | null; onError: string | null; auditLog: string | null; auditParameters: string | null }>(`SELECT
        current_setting('log_parameter_max_length',true) AS regular,
        current_setting('log_parameter_max_length_on_error',true) AS "onError",
        current_setting('pgaudit.log',true) AS "auditLog",
        current_setting('pgaudit.log_parameter',true) AS "auditParameters"`);
      return safePasswordLogging(result.rows[0]);
    });
  } catch { return false; }
}

async function createRuntimeRole(config: ClientConfig, roleName: string, password: string): Promise<boolean> {
  try {
    return await withClient(config, async client => {
      await client.query('SET log_parameter_max_length=0');
      await client.query('SET log_parameter_max_length_on_error=0');
      const logging = await client.query<{ regular: string | null; onError: string | null; auditLog: string | null; auditParameters: string | null }>(`SELECT
        current_setting('log_parameter_max_length',true) AS regular,
        current_setting('log_parameter_max_length_on_error',true) AS "onError",
        current_setting('pgaudit.log',true) AS "auditLog",
        current_setting('pgaudit.log_parameter',true) AS "auditParameters"`);
      if (!safePasswordLogging(logging.rows[0])) return false;
      await client.query('CREATE TEMP TABLE tenant_runtime_role_setup_guard(id integer)');
      await client.query(`CREATE FUNCTION pg_temp.create_tenant_runtime_role(role_name text,password_value text)
        RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
        BEGIN
          EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT', role_name,password_value);
          RETURN true;
        EXCEPTION WHEN OTHERS THEN
          RETURN false;
        END
        $body$`);
      const result = await client.query<{ created: boolean }>('SELECT pg_temp.create_tenant_runtime_role($1,$2) AS created', [roleName, password]);
      return result.rows[0]?.created === true;
    });
  } catch { return false; }
}

function safePasswordLogging(settings: { regular: string | null; onError: string | null; auditLog: string | null; auditParameters: string | null } | undefined): boolean {
  if (settings?.regular !== '0' || settings.onError !== '0' || settings.auditParameters === 'on') return false;
  const auditClasses = (settings.auditLog ?? '').toLowerCase().split(/[\s,]+/);
  return !auditClasses.some(value => value === 'all' || value === 'role');
}

function clientConfig(target: PgProvisioningTarget, credential: PgProvisioningCredential, database: string, timeoutMs = 3000): ClientConfig {
  return { host: target.host, port: target.port ?? 5432, database, user: credential.username, password: credential.password,
    ssl: target.ssl, connectionTimeoutMillis: timeoutMs, application_name: 'ts-foundation-provisioning' };
}

async function withClient<T>(config: ClientConfig, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client(config);
  // node-postgres emits a connection-level error separately from query rejection.
  client.on('error', ignoreConnectionError);
  try { await client.connect(); return await work(client); }
  finally { await client.end().catch(() => undefined); }
}

function ignoreConnectionError(error: Error): void { void error; }

function createdDatabaseName(workflowId: string, planVersion: number): string {
  return `tf_${digest(`${workflowId}:p${planVersion}`).slice(0, 32)}`;
}

function runtimeRoleName(workflowId: string, planVersion: number): string {
  return `tf_u_${digest(`${workflowId}:p${planVersion}`).slice(0, 24)}`;
}

function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function isIdentifier(value: unknown): value is string { return typeof value === 'string' && IDENTIFIER.test(value); }
function isOpaqueEvidenceReference(value: unknown): value is string {
  return isIdentifier(value) && !/(?:^|:)(?:https?|file|postgres(?:ql)?):/i.test(value)
    && !/(?:secret|password|token|credential|dsn|connection)/i.test(value);
}
function matchesCreateEvidence(value: unknown, input: ProvisioningProviderInput, target: PgProvisioningTarget,
  databaseName: string): value is PgProvisioningCreateEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const status = Object.getOwnPropertyDescriptor(value, 'status');
  const operationKey = Object.getOwnPropertyDescriptor(value, 'operationKey');
  const targetIdentity = Object.getOwnPropertyDescriptor(value, 'targetIdentity');
  const resolvedDatabase = Object.getOwnPropertyDescriptor(value, 'databaseName');
  const runtimeSecretRef = Object.getOwnPropertyDescriptor(value, 'runtimeSecretRef');
  const allowed = new Set(['status', 'operationKey', 'targetIdentity', 'databaseName', 'runtimeSecretRef']);
  if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.has(key))
    || !status || !('value' in status) || !operationKey || !('value' in operationKey)
    || !targetIdentity || !('value' in targetIdentity) || !resolvedDatabase || !('value' in resolvedDatabase)
    || runtimeSecretRef && !('value' in runtimeSecretRef)) return false;
  const row = value as PgProvisioningCreateEvidence;
  return ['CREATED', 'NO_EFFECT', 'UNKNOWN'].includes(row.status)
    && row.operationKey === input.operationKey && row.targetIdentity === target.targetIdentity
    && row.databaseName === databaseName
    && (row.runtimeSecretRef === undefined || isIdentifier(row.runtimeSecretRef));
}
function isDatabaseName(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= 63 && !value.includes('\0'); }
function validInput(value: ProvisioningProviderInput): boolean {
  return !!value && isIdentifier(value.workflowId) && isIdentifier(value.tenantId) && isIdentifier(value.operationKey)
    && isIdentifier(value.providerId) && isIdentifier(value.targetRef)
    && !!value.lease && value.lease.id === value.workflowId && isIdentifier(value.lease.owner)
    && Number.isSafeInteger(value.lease.attempt) && value.lease.attempt > 0
    && Number.isSafeInteger(value.planVersion) && value.planVersion > 0;
}
function quoteIdentifier(value: string): string { return `"${value.replaceAll('"', '""')}"`; }
function pgCode(error: unknown): string | undefined { return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined; }
function failed(): ProvisioningProviderOutcome { return { status: 'FAILED_NO_EFFECT' }; }
function unknown(): ProvisioningProviderOutcome { return { status: 'UNKNOWN' }; }
function confirmed(resourceRef: string, ownership: 'CREATED_BY_JOB' | 'ADOPTED_EXTERNAL', runtimeSecretRef: string,
  receiptRef: string | null, proof: Readonly<Record<string, string | number | boolean | null>>): ProvisioningProviderOutcome {
  return { status: 'CONFIRMED', resourceRef, ownership, runtimeSecretRef, receiptRef, proof };
}
