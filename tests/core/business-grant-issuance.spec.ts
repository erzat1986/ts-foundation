import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BusinessGrantIssuanceService } from '../../packages/tenant-core/src/application/business-grant-issuance.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';

const actor: TenantContext = {
  subjectId: 'issuer', sessionRef: 'session', identityVersion: 1,
  verifiedAt: '2026-11-27T00:00:00.000Z', selectedTenantId: 'tenant-a',
};
const now = '2026-11-27T12:00:00.000Z';
const command = { subjectId: 'recipient', targetTenantId: 'tenant-a', resource: 'reports', actions: ['read'] };

function replayService(grant: unknown) {
  let inserts = 0;
  const tx = {
    tenants: { async lockTree() {} },
    identities: { async verifyIdentity() {} },
    businessGrants: { async insertAccessGrant() { inserts += 1; } },
    idempotency: { async claimIdempotency() { return { status: 'COMPLETE', resultRef: JSON.stringify(grant) }; } },
  };
  const uow = { async transaction<T>(work: (scope: never) => Promise<T>) { return work(tx as never); } };
  const policy = { async grantAuthority() { return {
    allowedTargets: ['tenant-a'], resourceActions: { reports: ['read'] }, includeDescendants: false,
    maxExpiresAt: '2026-12-01T00:00:00.000Z', allowSelfGrant: false,
  }; } };
  const service = new BusinessGrantIssuanceService(uow as never, () => 'unused', { now: () => now }, policy as never);
  return { service, get inserts() { return inserts; } };
}

test('idempotent grant replay rejects expired or malformed validity intervals', async () => {
  const base = { id: 'grant-a', ...command, includeDescendants: false, validFrom: '2026-11-26T00:00:00.000Z',
    expiresAt: '2026-11-27T11:59:59.000Z', state: 'ACTIVE', version: 1 };
  for (const grant of [base, { ...base, validFrom: 'not-a-timestamp', expiresAt: '2026-11-28T00:00:00.000Z' }]) {
    const { service, inserts } = replayService(grant);
    await assert.rejects(service.issueGrant(actor, command, { idempotency: { key: 'replay-key', inputHash: 'a'.repeat(64) } }), /FORBIDDEN/);
    assert.equal(inserts, 0);
  }
});

test('issueGrant snapshots actor, command, action list, and request metadata before awaiting authority', async () => {
  let finishAuthority!: () => void;
  let authorityStarted!: () => void;
  const started = new Promise<void>(resolve => { authorityStarted = resolve; });
  const authorityGate = new Promise<void>(resolve => { finishAuthority = resolve; });
  const actorInput = { ...actor };
  const mutableActions = ['read'];
  const mutableCommand = { ...command, actions: mutableActions, expiresAt: '2026-11-30T00:00:00.000Z' };
  const options = { requestId: 'request-original' };
  const inserted: unknown[] = [];
  const audits: { requestId?: string }[] = [];
  const tx = {
    tenants: { async lockTree() {} },
    identities: { async verifyIdentity() {} },
    businessGrants: { async insertAccessGrant(grant: unknown) { inserted.push(grant); } },
    async appendAudit(entry: { requestId?: string }) { audits.push(entry); },
    async appendOutbox() {},
  };
  const uow = { async transaction<T>(work: (scope: never) => Promise<T>) { return work(tx as never); } };
  const policy = { async grantAuthority(_issuer: unknown, request: unknown) {
    authorityStarted();
    await authorityGate;
    return { allowedTargets: ['tenant-a'], resourceActions: { reports: ['read'] }, includeDescendants: false,
      maxExpiresAt: '2026-12-01T00:00:00.000Z', allowSelfGrant: false, request };
  } };
  const service = new BusinessGrantIssuanceService(uow as never, () => 'grant-created', { now: () => now }, policy as never);

  const issued = service.issueGrant(actorInput, mutableCommand, options);
  await started;
  actorInput.subjectId = 'attacker';
  mutableCommand.subjectId = 'attacker';
  mutableCommand.targetTenantId = 'tenant-b';
  mutableCommand.resource = 'admin';
  mutableActions[0] = 'delete';
  mutableCommand.expiresAt = '2027-01-01T00:00:00.000Z';
  options.requestId = 'request-mutated';
  finishAuthority();

  const grant = await issued;
  assert.deepEqual({ issuer: grant.subjectId, tenant: grant.targetTenantId, resource: grant.resource,
    actions: grant.actions, expiresAt: grant.expiresAt }, {
    issuer: 'recipient', tenant: 'tenant-a', resource: 'reports', actions: ['read'], expiresAt: '2026-11-30T00:00:00.000Z',
  });
  assert.equal(audits[0]?.requestId, 'request-original');
});
