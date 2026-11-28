import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { ProvisioningResourceService } from '../../packages/tenant-core/src/application/provisioning-resource.js';
import type { ProvisioningPlan } from '../../packages/tenant-core/src/model/provisioning-plan.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { ProvisioningResource } from '../../packages/tenant-core/src/model/provisioning-resource.js';
import type { ProvisioningResourceProvider } from '../../packages/tenant-core/src/ports/provisioning-resource.js';
import { normalizeProvisioningProof, transitionProvisioningResource } from '../../packages/tenant-core/src/policies/provisioning-resource.js';

const actor: TenantContext = { subjectId: 'admin', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z', selectedTenantId: 'ignored' };
const lease = Object.freeze({ id: 'workflow-a', owner: 'worker-a', attempt: 1 });

function setup(targetKind: ProvisioningPlan['targetKind'] = 'CREATE_NEW', overrides: Partial<ProvisioningResourceProvider> = {}) {
  const calls: string[] = [];
  const records: ProvisioningResource[] = [];
  const events: string[] = [];
  const checks: string[] = [];
  const plan: ProvisioningPlan = Object.freeze({ tenantId: 'tenant-a', version: 4, targetKind, providerId: 'postgres', targetRef: 'profile-a', migrationPolicyId: 'schema-v3', routes: Object.freeze([{ moduleId: 'orders', alias: 'primary', expectedBindingVersion: null }]), createdAt: '2026-01-01T00:00:00.000Z' });
  const workflow = { id: 'workflow-a', tenantId: 'tenant-a', planVersion: 4, type: 'PROVISION' as const, initiatorSubjectId: 'admin', authorizedSubjectId: 'admin', state: 'RUNNING', owner: lease.owner, attempt: lease.attempt, leaseUntil: '2026-01-01T01:00:00.000Z' };
  const provider: ProvisioningResourceProvider = {
    async create(input) { calls.push(`create:${input.operationKey}`); return { status: 'CONFIRMED', resourceRef: 'database-a', ownership: 'CREATED_BY_JOB', receiptRef: 'receipt-a', proof: { marker: 'verified' }, runtimeSecretRef: 'secretref-a' }; },
    async lookup(input) { calls.push(`lookup:${input.operationKey}`); return { status: 'UNKNOWN' }; },
    async reconcileCreate(input, evidenceRef) { calls.push(`reconcile:${input.operationKey}:${evidenceRef}`); return { status: 'UNKNOWN' }; },
    async adopt(input) { calls.push(`adopt:${input.operationKey}`); return { status: 'CONFIRMED', resourceRef: 'database-external', ownership: 'ADOPTED_EXTERNAL', receiptRef: 'receipt-adopt', proof: { identity: 'checked' }, runtimeSecretRef: 'secretref-existing' }; },
    async applyApprovedMigrations(input) { calls.push(`migrate:${input.migrationPolicyId}`); return { status: 'CONFIRMED', receiptRef: 'receipt-migration', proof: { migration: input.migrationPolicyId } }; },
    async verify(input) { calls.push(`verify:${input.migrationPolicyId}`); return { status: 'CONFIRMED', receiptRef: 'receipt-verify', proof: { schemaVersion: 3 } }; },
    ...overrides,
  };
  const uow = { async transaction<T>(work: (tx: never) => Promise<T>) {
    const tx = {
      management: { async checkManagement(_actor: TenantContext, tenantId: string, action: string) { checks.push(`${tenantId}:${action}`); } },
      workflows: { async get(id: string) { return id === workflow.id ? workflow : null; } },
      plans: { async get(tenantId: string, version: number) { return tenantId === plan.tenantId && version === plan.version ? plan : null; } },
      resources: {
        async getLatest(workflowId: string) { return records.filter(r => r.workflowId === workflowId).at(-1) ?? null; },
        async assertExecutionLease() {},
        async create(record: ProvisioningResource) { records.push(record); },
        async compareAndSet(record: ProvisioningResource, expectedVersion: number) {
          const index = records.findIndex(r => r.operationKey === record.operationKey);
          if (index < 0 || records[index]!.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT');
          records[index] = record;
        },
      },
      async appendAudit(entry: { action: string }) { events.push(`audit:${entry.action}`); },
      async appendOutbox(entry: { type: string }) { events.push(`outbox:${entry.type}`); },
    };
    return work(tx as never);
  } };
  let id = 0;
  const service = new ProvisioningResourceService({ uow, provider, clock: { now: () => '2026-01-01T00:00:00.000Z' }, nextId: () => `event-${++id}` });
  return { service, calls, checks, events, records, provider };
}

test('persists CREATE intent before one provider call and records only opaque ownership evidence', async () => {
  let intentWasDurable = false;
  const s = setup('CREATE_NEW', { async create(input) {
    s.calls.push(`create:${input.operationKey}`);
    assert.deepEqual(input.lease, lease, 'provider receives the current execution fencing token');
    intentWasDurable = s.records.some(r => r.operationKey === input.operationKey && r.status === 'PENDING');
    return { status: 'CONFIRMED', resourceRef: 'database-a', ownership: 'CREATED_BY_JOB', receiptRef: 'receipt-a', proof: { marker: 'verified' }, runtimeSecretRef: 'secretref-a' };
  } });
  const result = await s.service.createResource(actor, 'workflow-a', lease);
  assert.equal(intentWasDurable, true);
  assert.equal(result.status, 'RESOURCE_CONFIRMED');
  assert.equal(result.ownership, 'CREATED_BY_JOB');
  assert.equal(result.resourceRef, 'database-a');
  assert.equal(JSON.stringify(result).includes('password'), false);
  assert.equal(s.calls.length, 1);
  assert.match(s.records[0]!.operationKey, /workflow-a.*4.*create/);
});

test('unknown CREATE is durable and reconciliation only looks up the stable operation key', async () => {
  const s = setup('CREATE_NEW', {
    async create(input) { assert.deepEqual(input.lease, lease); s.calls.push(`create:${input.operationKey}`); throw new Error('network timeout'); },
    async lookup(input) { assert.deepEqual(input.lease, lease); s.calls.push(`lookup:${input.operationKey}`); return { status: 'UNKNOWN' }; },
  });
  const first = await s.service.createResource(actor, 'workflow-a', lease);
  assert.equal(first.status, 'CREATE_UNKNOWN');
  const key = s.records[0]!.operationKey;
  const second = await s.service.reconcileCreate(actor, 'workflow-a', lease);
  assert.equal(second.status, 'CREATE_UNKNOWN');
  assert.deepEqual(s.calls, [`create:${key}`, `lookup:${key}`]);
  assert.equal(s.records[0]!.operationKey, key);
});

test('controlled CREATE reconciliation persists provider-verified evidence without advancing other steps', async () => {
  const evidenceRef = 'incident-2026-042';
  const s = setup('CREATE_NEW', {
    async create() { return { status: 'UNKNOWN' }; },
    async reconcileCreate(input, reference) {
      assert.deepEqual(input.lease, lease);
      assert.equal(input.targetRef, 'profile-a');
      assert.equal(reference, evidenceRef);
      s.calls.push(`reconcile:${input.operationKey}:${reference}`);
      return { status: 'CONFIRMED', resourceRef: 'database-a', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'secretref-a', evidenceDigest: 'a'.repeat(64), proof: { marker: 'verified' } };
    },
  });
  const unknown = await s.service.createResource(actor, 'workflow-a', lease);
  assert.equal(unknown.status, 'CREATE_UNKNOWN');

  const reconciled = await s.service.reconcileCreateWithEvidence(actor, 'workflow-a', lease, evidenceRef);

  assert.equal(reconciled.status, 'RESOURCE_CONFIRMED');
  assert.deepEqual(reconciled.proof, { marker: 'verified', evidenceDigest: 'a'.repeat(64) });
  assert.deepEqual(s.events.slice(-2), [
    'audit:tenant.provisioning-resource.reconciled',
    'outbox:tenant.provisioning-resource.reconciled',
  ]);
  assert.equal(JSON.stringify({ record: reconciled, events: s.events }).includes(evidenceRef), false);
  assert.deepEqual(s.calls.map(call => call.split(':')[0]), ['reconcile']);
});

test('controlled CREATE reconciliation rejects URL-like evidence references before provider invocation', async () => {
  const s = setup('CREATE_NEW', { async create() { return { status: 'UNKNOWN' }; } });
  await s.service.createResource(actor, 'workflow-a', lease);

  await assert.rejects(s.service.reconcileCreateWithEvidence(actor, 'workflow-a', lease, 'https://db.example/secret'),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.equal(s.calls.some(call => call.startsWith('reconcile:')), false);
  assert.deepEqual(s.events.slice(-2), ['audit:tenant.provisioning-resource.create_unknown', 'outbox:tenant.provisioning-resource.create_unknown']);
});

test('incomplete controlled reconciliation evidence remains CREATE_UNKNOWN', async () => {
  const s = setup('CREATE_NEW', {
    async create() { return { status: 'UNKNOWN' }; },
    async reconcileCreate() { return { status: 'CONFIRMED', resourceRef: 'database-a', ownership: 'CREATED_BY_JOB', evidenceDigest: 'bad-digest' } as never; },
  });
  await s.service.createResource(actor, 'workflow-a', lease);

  const result = await s.service.reconcileCreateWithEvidence(actor, 'workflow-a', lease, 'incident-2026-043');

  assert.equal(result.status, 'CREATE_UNKNOWN');
  assert.equal(result.outcome, 'UNKNOWN');
  assert.deepEqual(result.proof, {});
});

test('controlled reconciliation provider failures remain UNKNOWN and never imply no effect', async () => {
  const s = setup('CREATE_NEW', {
    async create() { return { status: 'UNKNOWN' }; },
    async reconcileCreate() { throw new Error('evidence service unavailable'); },
  });
  await s.service.createResource(actor, 'workflow-a', lease);

  const result = await s.service.reconcileCreateWithEvidence(actor, 'workflow-a', lease, 'incident-2026-044');

  assert.equal(result.status, 'CREATE_UNKNOWN');
  assert.equal(result.outcome, 'UNKNOWN');
  assert.equal(result.resourceRef, null);
  assert.deepEqual(s.events.slice(-2), [
    'audit:tenant.provisioning-resource.reconciled',
    'outbox:tenant.provisioning-resource.reconciled',
  ]);
});

test('controlled reconciliation FAILED_NO_EFFECT requires a valid evidence digest', async () => {
  const s = setup('CREATE_NEW', {
    async create() { return { status: 'UNKNOWN' }; },
    async reconcileCreate() { return { status: 'FAILED_NO_EFFECT', evidenceDigest: 'b'.repeat(64) }; },
  });
  await s.service.createResource(actor, 'workflow-a', lease);

  const result = await s.service.reconcileCreateWithEvidence(actor, 'workflow-a', lease, 'incident-2026-045');

  assert.equal(result.status, 'FAILED');
  assert.equal(result.outcome, 'FAILED_NO_EFFECT');
  assert.deepEqual(result.proof, { evidenceDigest: 'b'.repeat(64) });
});

test('controlled reconciliation replay is idempotent only for the same evidence and reauthorizes', async () => {
  const s = setup('CREATE_NEW', {
    async create() { return { status: 'UNKNOWN' }; },
    async reconcileCreate(_input, evidenceRef) { return { status: 'CONFIRMED', resourceRef: 'database-a', ownership: 'CREATED_BY_JOB',
      runtimeSecretRef: 'secretref-a', evidenceDigest: evidenceRef === 'incident-a' ? 'a'.repeat(64) : 'c'.repeat(64) }; },
  });
  await s.service.createResource(actor, 'workflow-a', lease);
  const first = await s.service.reconcileCreateWithEvidence(actor, 'workflow-a', lease, 'incident-a');
  const eventCount = s.events.length;

  const replay = await s.service.reconcileCreateWithEvidence(actor, 'workflow-a', lease, 'incident-a');
  assert.equal(replay, first);
  assert.equal(s.events.length, eventCount, 'replay does not append a second decision');
  assert.equal(s.checks.filter(check => check === 'tenant-a:tenant:provision').length, 6,
    'first reconcile checks before provider and before commit; replay checks before provider and before returning');

  await assert.rejects(s.service.reconcileCreateWithEvidence(actor, 'workflow-a', lease, 'incident-b'),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
});

test('provider authorization errors propagate instead of becoming an ambiguous UNKNOWN outcome', async () => {
  const denial = new TenantError('FORBIDDEN');
  const s = setup('CREATE_NEW', { async create() { throw denial; } });
  await assert.rejects(s.service.createResource(actor, 'workflow-a', lease), error => error === denial);
  assert.equal(s.records.length, 1);
  assert.equal(s.records[0]!.status, 'PENDING');
});

test('lookup confirmation records CREATED_BY_JOB; not-found/unknown never authorizes blind CREATE', async () => {
  const s = setup('CREATE_NEW', { async create(input) { s.calls.push(`create:${input.operationKey}`); return { status: 'UNKNOWN' }; }, async lookup(input) {
    s.calls.push(`lookup:${input.operationKey}`);
    return { status: 'CONFIRMED', resourceRef: 'database-confirmed', ownership: 'CREATED_BY_JOB', receiptRef: 'receipt-confirmed', proof: { marker: 'operation-key' }, runtimeSecretRef: 'secretref-confirmed' };
  } });
  await s.service.createResource(actor, 'workflow-a', lease);
  const reconciled = await s.service.reconcileCreate(actor, 'workflow-a', lease);
  assert.equal(reconciled.status, 'RESOURCE_CONFIRMED');
  assert.equal(reconciled.ownership, 'CREATED_BY_JOB');
  assert.deepEqual(s.calls.map(c => c.split(':')[0]), ['create', 'lookup']);
});

test('incomplete CONFIRMED CREATE evidence is persisted as UNKNOWN, never as a confirmed outcome', async () => {
  const s = setup('CREATE_NEW', { async create(input) {
    s.calls.push(`create:${input.operationKey}`);
    return { status: 'CONFIRMED', resourceRef: 'database-a', ownership: 'CREATED_BY_JOB' };
  } });
  const result = await s.service.createResource(actor, 'workflow-a', lease);
  assert.equal(result.status, 'CREATE_UNKNOWN');
  assert.equal(result.outcome, 'UNKNOWN');
  assert.equal(result.runtimeSecretRef, null);
});

test('only a confirmed no-effect failure permits an explicit CREATE attempt with a new operation key', async () => {
  let attempts = 0;
  const s = setup('CREATE_NEW', { async create(input) {
    s.calls.push(`create:${input.operationKey}`);
    attempts += 1;
    return attempts === 1 ? { status: 'FAILED_NO_EFFECT' } : {
      status: 'CONFIRMED', resourceRef: 'database-retried', ownership: 'CREATED_BY_JOB', runtimeSecretRef: 'secretref-retried',
    };
  } });
  const failed = await s.service.createResource(actor, 'workflow-a', lease);
  assert.equal(failed.status, 'FAILED');
  const succeeded = await s.service.createResource(actor, 'workflow-a', lease);
  assert.equal(succeeded.status, 'RESOURCE_CONFIRMED');
  assert.notEqual(s.records[0]!.operationKey, s.records[1]!.operationKey);
  assert.equal(s.records[1]!.attempt, 2);
  assert.deepEqual(s.calls.map(call => call.split(':')[0]), ['create', 'create']);
});

test('ADOPT only calls the adopt capability and always records external ownership', async () => {
  let creates = 0;
  const s = setup('ADOPT_EXISTING', { async create() { creates += 1; throw new Error('must not create'); } });
  const result = await s.service.adoptExisting(actor, 'workflow-a', lease);
  assert.equal(result.status, 'ADOPTED_EXTERNAL');
  assert.equal(result.ownership, 'ADOPTED_EXTERNAL');
  assert.equal(creates, 0);
  assert.equal(s.calls.length, 1);
  assert.match(s.calls[0]!, /^adopt:/);
  assert.equal('delete' in s.provider, false);
});

test('UNKNOWN ADOPT remains blocked and does not replay or append another intent', async () => {
  const s = setup('ADOPT_EXISTING', { async adopt(input) {
    s.calls.push(`adopt:${input.operationKey}`);
    assert.deepEqual(input.lease, lease);
    return { status: 'UNKNOWN' };
  } });

  const first = await s.service.adoptExisting(actor, 'workflow-a', lease);
  const second = await s.service.adoptExisting(actor, 'workflow-a', lease);
  assert.equal(first.status, 'UNKNOWN');
  assert.equal(second.status, 'UNKNOWN');
  assert.equal(s.calls.length, 1);
  assert.equal(s.records.length, 1);
  assert.equal(s.records[0]?.operationKey, s.calls[0]?.slice('adopt:'.length));
});

test('migration and verification receive the approved policy and current execution lease', async () => {
  const s = setup('ADOPT_EXISTING', {
    async applyApprovedMigrations(input) { assert.deepEqual(input.lease, lease); s.calls.push(`migrate:${input.migrationPolicyId}`); return { status: 'CONFIRMED', receiptRef: 'receipt-migration', proof: { migration: input.migrationPolicyId } }; },
    async verify(input) { assert.deepEqual(input.lease, lease); s.calls.push(`verify:${input.migrationPolicyId}`); return { status: 'CONFIRMED', receiptRef: 'receipt-verify', proof: { schemaVersion: 3 } }; },
  });
  await s.service.adoptExisting(actor, 'workflow-a', lease);
  const migrated = await s.service.applyApprovedMigrations(actor, 'workflow-a', lease);
  assert.equal(migrated.status, 'MIGRATED');
  assert.deepEqual(s.calls, [s.calls[0], 'migrate:schema-v3']);
  assert.equal('sql' in (s.provider as object), false);
  const verified = await s.service.verifyResource(actor, 'workflow-a', lease);
  assert.equal(verified.status, 'VERIFIED');
  assert.deepEqual(s.calls.slice(-1), ['verify:schema-v3']);
});

test('MIGRATE and VERIFY cannot confirm from status alone without receipt or proof', async () => {
  const migration = setup('ADOPT_EXISTING', {
    async applyApprovedMigrations() { return { status: 'CONFIRMED' }; },
  });
  await migration.service.adoptExisting(actor, 'workflow-a', lease);
  const migrationResult = await migration.service.applyApprovedMigrations(actor, 'workflow-a', lease);
  assert.equal(migrationResult.status, 'UNKNOWN');
  assert.equal(migrationResult.outcome, 'UNKNOWN');

  const verification = setup('ADOPT_EXISTING', {
    async verify() { return { status: 'CONFIRMED' }; },
  });
  await verification.service.adoptExisting(actor, 'workflow-a', lease);
  await verification.service.applyApprovedMigrations(actor, 'workflow-a', lease);
  const verificationResult = await verification.service.verifyResource(actor, 'workflow-a', lease);
  assert.equal(verificationResult.status, 'UNKNOWN');
  assert.equal(verificationResult.outcome, 'UNKNOWN');
});

test('schema verification UNKNOWN or failure cannot produce a verified resource', async () => {
  const unknown = setup('ADOPT_EXISTING', { async verify() { return { status: 'UNKNOWN' }; } });
  await unknown.service.adoptExisting(actor, 'workflow-a', lease);
  await unknown.service.applyApprovedMigrations(actor, 'workflow-a', lease);
  assert.equal((await unknown.service.verifyResource(actor, 'workflow-a', lease)).status, 'UNKNOWN');
  const failed = setup('ADOPT_EXISTING', { async verify() { return { status: 'FAILED_NO_EFFECT' }; } });
  await failed.service.adoptExisting(actor, 'workflow-a', lease);
  await failed.service.applyApprovedMigrations(actor, 'workflow-a', lease);
  assert.equal((await failed.service.verifyResource(actor, 'workflow-a', lease)).status, 'FAILED');
});

test('a confirmed no-effect MIGRATE failure can be retried with a new attempt and operation key', async () => {
  let calls = 0;
  const s = setup('ADOPT_EXISTING', { async applyApprovedMigrations() {
    calls += 1;
    return calls === 1 ? { status: 'FAILED_NO_EFFECT' } : { status: 'CONFIRMED', receiptRef: 'receipt-migrate-retry', proof: { migration: 'schema-v3' } };
  } });
  await s.service.adoptExisting(actor, 'workflow-a', lease);

  const failed = await s.service.applyApprovedMigrations(actor, 'workflow-a', lease);
  assert.equal(failed.status, 'FAILED');
  const retried = await s.service.applyApprovedMigrations(actor, 'workflow-a', lease);

  assert.equal(retried.status, 'MIGRATED');
  assert.equal(calls, 2);
  assert.deepEqual(s.records.map(record => [record.step, record.attempt]), [['ADOPT', 1], ['MIGRATE', 1], ['MIGRATE', 2]]);
  assert.notEqual(s.records[1]!.operationKey, s.records[2]!.operationKey);
});

test('recordUnknown cannot erase a completed ownership or verification result', async () => {
  const s = setup('CREATE_NEW');
  await s.service.createResource(actor, 'workflow-a', lease);
  const before = s.records[0];
  await assert.rejects(s.service.recordUnknown(actor, 'workflow-a', lease),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
  assert.equal(s.records[0], before);
});

test('every resource step reauthorizes and rejects unknown workflow or plan versions', async () => {
  const s = setup();
  await s.service.createResource(actor, 'workflow-a', lease);
  assert.deepEqual(s.checks, ['tenant-a:tenant:provision', 'tenant-a:tenant:provision']);
  await assert.rejects(s.service.createResource(actor, 'missing-workflow', { ...lease, id: 'missing-workflow' }), (error: unknown) => error instanceof TenantError && error.code === 'NOT_FOUND');
});

test('operation keys are internal, deterministic per workflow-plan-step, and input cannot override them', async () => {
  const first = setup();
  const second = setup();
  const left = await first.service.createResource(actor, 'workflow-a', lease);
  const right = await second.service.createResource(actor, 'workflow-a', lease);
  assert.equal(left.operationKey, right.operationKey);
  await assert.rejects(Reflect.apply(first.service.createResource, first.service, [actor, { workflowId: 'workflow-a', operationKey: 'attacker-key' }, lease]),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('resource service requires a lease on every mutating step', async () => {
  const s = setup();
  for (const method of [s.service.createResource, s.service.reconcileCreate, s.service.adoptExisting,
    s.service.applyApprovedMigrations, s.service.verifyResource, s.service.recordUnknown]) {
    await assert.rejects(Reflect.apply(method, s.service, [actor, 'workflow-a']),
      (error: unknown) => error instanceof TenantError && error.code === 'INVALID_LEASE');
  }
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.records, []);
});

test('provisioning resource transitions reject malformed states, extra fields, and accessor proofs', async () => {
  const s = setup('CREATE_NEW', { async create() { return { status: 'UNKNOWN' }; } });
  const current = await s.service.createResource(actor, 'workflow-a', lease);
  const valid = { status: 'RESOURCE_CONFIRMED', outcome: 'CONFIRMED', resourceRef: 'database-a', ownership: 'CREATED_BY_JOB',
    receiptRef: 'receipt-a', runtimeSecretRef: 'secretref-a', proof: { marker: 'safe' } } as const;
  const invalid = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';
  const timestamp = '2026-01-01T00:01:00.000Z';

  assert.throws(() => transitionProvisioningResource(current, { ...valid, status: 'FAILED' } as never, timestamp), invalid);
  assert.throws(() => transitionProvisioningResource(current, { ...valid, unexpected: true } as never, timestamp), invalid);
  let getterCalls = 0;
  const unsafeProof = Object.defineProperty({}, 'marker', { enumerable: true, get() { getterCalls += 1; throw new Error('proof getter executed'); } });
  assert.equal(normalizeProvisioningProof(unsafeProof), null);
  assert.throws(() => transitionProvisioningResource(current, { ...valid, proof: unsafeProof } as never, timestamp), invalid);
  assert.equal(getterCalls, 0);
});

test('provisioning resource transitions reject invalid or regressing timestamps', async () => {
  const current = setup('CREATE_NEW', { async create() { return { status: 'UNKNOWN' }; } });
  const record = await current.service.createResource(actor, 'workflow-a', lease);
  const change = { status: 'CREATE_UNKNOWN', outcome: 'UNKNOWN', resourceRef: null, ownership: null,
    receiptRef: null, runtimeSecretRef: null, proof: {} } as const;
  const invalid = (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT';

  assert.throws(() => transitionProvisioningResource(record, change, '2025-12-31T23:59:59.999Z'), invalid);
  assert.throws(() => transitionProvisioningResource({ ...record, updatedAt: 'not-a-timestamp' }, change,
    '2026-01-01T00:01:00.000Z'), invalid);
});
