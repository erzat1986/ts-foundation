import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError, TenantProvisioningRequestService } from '../../packages/tenant-core/src/index.js';
import type { TenantContext } from '../../packages/tenant-core/src/index.js';

const actor: TenantContext = {
  subjectId: 'admin-1', sessionRef: 'session-1', identityVersion: 1,
  verifiedAt: '2026-11-19T00:00:00.000Z', selectedTenantId: 'tenant-a',
};

function harness() {
  const order: string[] = [];
  const authorizedTenants: string[] = [];
  const records = new Map<string, { readonly hash: string; readonly workflowId: string }>();
  let nextId = 0;
  let authorized = true;
  const scope = {
    management: {
      async checkManagement(_actor: TenantContext, _tenantId: string, action: string) {
        authorizedTenants.push(_tenantId);
        order.push(`authorize:${action}`);
        if (!authorized) throw new TenantError('FORBIDDEN');
      },
    },
    workflowRequests: {
      async createOrReplay(input: {
        readonly idempotencyKey: { readonly subjectId: string; readonly scope: string; readonly operation: string; readonly key: string };
        readonly inputHash: string;
        readonly workflow: { readonly id: string };
      }) {
        order.push('persist');
        const key = `${input.idempotencyKey.subjectId}:${input.idempotencyKey.scope}:${input.idempotencyKey.operation}:${input.idempotencyKey.key}`;
        const current = records.get(key);
        if (current) {
          if (current.hash !== input.inputHash) throw new TenantError('IDEMPOTENCY_CONFLICT');
          return { status: 'REPLAYED' as const, workflowId: current.workflowId };
        }
        records.set(key, { hash: input.inputHash, workflowId: input.workflow.id });
        return { status: 'CREATED' as const, workflowId: input.workflow.id };
      },
    },
  };
  const uow = { async transaction<T>(work: (tx: typeof scope) => Promise<T>) { return work(scope); } };
  const service = new TenantProvisioningRequestService({
    uow,
    hasher: { async hash(canonical: string) { return canonical; } },
    clock: { now() { return '2026-11-19T01:02:03.000Z'; } },
    nextId() { nextId += 1; return `id-${nextId}`; },
  });
  return { service, order, authorizedTenants, setAuthorized(value: boolean) { authorized = value; } };
}

test('rejects malformed tenant ids and idempotency keys before opening a transaction', async () => {
  const { service, order } = harness();
  await assert.rejects(service.request(actor, { tenantId: ' ', idempotencyKey: 'key-1', requestId: 'req-1', planVersion: 1 }), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  await assert.rejects(service.request(actor, { tenantId: 'tenant-a', idempotencyKey: '', requestId: 'req-1', planVersion: 1 }), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  await assert.rejects(service.request(actor, { tenantId: 'tenant-a', idempotencyKey: 'k'.repeat(201), requestId: 'req-1', planVersion: 1 }), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  await assert.rejects(service.request(actor, { tenantId: 'tenant-a', idempotencyKey: 'key-1', requestId: '', planVersion: 1 }), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  await assert.rejects(service.request(actor, { tenantId: 'tenant-a', idempotencyKey: 'key-1', requestId: 'req-1', planVersion: 0 }), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.deepEqual(order, []);
});

test('rejects absent or malformed actor before reading identity fields', async () => {
  const { service, order } = harness();
  const command = { tenantId: 'tenant-a', idempotencyKey: 'key', requestId: 'req', planVersion: 1 };
  await assert.rejects(service.request(undefined as never, command), (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  await assert.rejects(service.request({ ...actor, subjectId: '' } as TenantContext, command),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.deepEqual(order, []);
});

test('rechecks management before each persistence attempt and replays the original workflow id', async () => {
  const { service, order } = harness();
  const created = await service.request(actor, { tenantId: 'tenant-a', idempotencyKey: 'request-1', requestId: 'req-1', planVersion: 1 });
  const replayed = await service.request(actor, { tenantId: 'tenant-a', idempotencyKey: 'request-1', requestId: 'req-2', planVersion: 1 });
  assert.deepEqual(created, { workflowId: 'id-1', tenantId: 'tenant-a', type: 'PROVISION', planVersion: 1, initiatorSubjectId: 'admin-1', status: 'CREATED' });
  assert.deepEqual(replayed, { ...created, status: 'REPLAYED' });
  assert.deepEqual(order, ['authorize:tenant:provision', 'persist', 'authorize:tenant:provision', 'persist']);
});

test('provisioning request accepts a verified actor without tenant selection and authorizes the command tenant', async () => {
  const { service, authorizedTenants } = harness();
  const unaffiliatedActor: TenantContext = { ...actor, selectedTenantId: null };
  const result = await service.request(unaffiliatedActor,
    { tenantId: 'tenant-a', idempotencyKey: 'unaffiliated-request', requestId: 'req-unaffiliated', planVersion: 1 });
  assert.equal(result.tenantId, 'tenant-a');
  assert.deepEqual(authorizedTenants, ['tenant-a']);
});

test('rejects reuse of one idempotency key for a different tenant payload', async () => {
  const { service } = harness();
  await service.request(actor, { tenantId: 'tenant-a', idempotencyKey: 'request-2', requestId: 'req-3', planVersion: 1 });
  await assert.rejects(service.request(actor, { tenantId: 'tenant-b', idempotencyKey: 'request-2', requestId: 'req-4', planVersion: 1 }), (error: unknown) => error instanceof TenantError && error.code === 'IDEMPOTENCY_CONFLICT');
});

test('pins plan version in canonical idempotency input and rejects reuse of a key for another version', async () => {
  const { service } = harness();
  await service.request(actor, { tenantId: 'tenant-a', idempotencyKey: 'version-key', requestId: 'v1', planVersion: 1 });
  await assert.rejects(service.request(actor, { tenantId: 'tenant-a', idempotencyKey: 'version-key', requestId: 'v2', planVersion: 2 }),
    (error: unknown) => error instanceof TenantError && error.code === 'IDEMPOTENCY_CONFLICT');
});

test('does not replay a workflow after current management permission is revoked', async () => {
  const { service, setAuthorized } = harness();
  const command = { tenantId: 'tenant-a', idempotencyKey: 'request-3', requestId: 'req-5', planVersion: 1 };
  await service.request(actor, command);
  setAuthorized(false);
  await assert.rejects(service.request(actor, command), (error: unknown) => error instanceof TenantError && error.code === 'FORBIDDEN');
});

test('snapshots mutable actor and command before awaiting authorization', async () => {
  let authorizeStarted!: () => void;
  let releaseAuthorization!: () => void;
  const authorizationStarted = new Promise<void>(resolve => { authorizeStarted = resolve; });
  const authorizationGate = new Promise<void>(resolve => { releaseAuthorization = resolve; });
  let authorizedSubject = '';
  let authorizedTenant = '';
  let persisted: { readonly inputHash: string; readonly workflow: { readonly id: string; readonly tenantId: string; readonly initiatorSubjectId: string; readonly planVersion: number }; readonly audit: { readonly actorId: string; readonly requestId: string }; readonly idempotencyKey: { readonly key: string } } | undefined;
  let canonicalInput = '';
  const service = new TenantProvisioningRequestService({
    uow: {
      async transaction<T>(work: (scope: { management: { checkManagement(actor: TenantContext, tenantId: string, action: string): Promise<void> }; workflowRequests: { createOrReplay(input: NonNullable<typeof persisted>): Promise<{ status: 'CREATED'; workflowId: string }> } }) => Promise<T>) {
        return work({
          management: { async checkManagement(currentActor, tenantId) { authorizedSubject = currentActor.subjectId; authorizedTenant = tenantId; authorizeStarted(); await authorizationGate; } },
          workflowRequests: { async createOrReplay(input) { persisted = input; return { status: 'CREATED', workflowId: input.workflow.id }; } },
        });
      },
    },
    hasher: { async hash(input) { canonicalInput = input; return 'f'.repeat(64); } },
    clock: { now: () => '2026-11-19T01:02:03.000Z' },
    nextId: (() => { let id = 0; return () => `snapshot-${++id}`; })(),
  });
  const command = { tenantId: 'tenant-a', idempotencyKey: 'request-a', requestId: 'request-id-a', planVersion: 7 };
  const mutableActor = { ...actor };
  const pending = service.request(mutableActor, command);
  await authorizationStarted;
  command.tenantId = 'tenant-b';
  command.idempotencyKey = 'request-b';
  command.requestId = 'request-id-b';
  command.planVersion = 8;
  mutableActor.subjectId = 'admin-b';
  mutableActor.sessionRef = 'session-b';
  releaseAuthorization();
  const result = await pending;

  assert.equal(canonicalInput, 'tenant-provision-request:v2\n{"tenantId":"tenant-a","type":"PROVISION","planVersion":7}');
  assert.equal(authorizedTenant, 'tenant-a');
  assert.equal(authorizedSubject, 'admin-1');
  assert.equal(persisted?.workflow.tenantId, 'tenant-a');
  assert.equal(persisted?.workflow.initiatorSubjectId, 'admin-1');
  assert.equal(persisted?.workflow.planVersion, 7);
  assert.equal(persisted?.idempotencyKey.key, 'request-a');
  assert.equal(persisted?.audit.actorId, 'admin-1');
  assert.equal(persisted?.audit.requestId, 'request-id-a');
  assert.equal(result.tenantId, 'tenant-a');
  assert.equal(result.initiatorSubjectId, 'admin-1');
});
