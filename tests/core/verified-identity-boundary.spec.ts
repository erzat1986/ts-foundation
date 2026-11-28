import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BootstrapService } from '../../packages/tenant-core/src/application/bootstrap.js';
import { MembershipService } from '../../packages/tenant-core/src/application/membership.js';
import type { VerifiedIdentity } from '../../packages/tenant-core/src/model/identity.js';
import type { UnitOfWork } from '../../packages/tenant-core/src/ports/index.js';

const identity = () => ({
  subjectId: 'subject-a', sessionRef: 'session-a', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00.000Z',
});

function barrier() {
  let started!: () => void;
  let release!: () => void;
  return {
    started: new Promise<void>(resolve => { started = resolve; }),
    wait: () => new Promise<void>(resolve => { release = resolve; }),
    begin: () => started(),
    continue: () => release(),
  };
}

test('bootstrap uses one verified identity across asynchronous revalidation', async () => {
  const subject = identity();
  const gate = barrier();
  const revalidation = gate.wait();
  let verifiedSubject = '';
  let claimedSubject = '';
  let ownerSubject = '';
  let auditSubject = '';
  const tx = {
    tenants: { async lockTree() {}, async insert() {}, async insertClosure() {} },
    identities: {
      async verifyIdentity(value: VerifiedIdentity) { verifiedSubject = value.subjectId; gate.begin(); await revalidation; },
      async claimBootstrap(value: string) { claimedSubject = value; },
      async grantAdministrator(value: { readonly subjectId: string }) { ownerSubject = value.subjectId; },
    },
    async appendAudit(value: { readonly actorId: string }) { auditSubject = value.actorId; },
    async appendOutbox() {},
  };
  const uow = { async transaction(work: (scope: never) => unknown) { return work(tx as never); } } as unknown as UnitOfWork;
  const service = new BootstrapService(uow, (() => { let id = 0; return () => `id-${++id}`; })(), {
    now: () => '2026-01-01T00:00:00.000Z',
  });

  const pending = service.bootstrapOnce(subject, 'Root');
  await gate.started;
  subject.subjectId = 'subject-b';
  gate.continue();
  await pending;

  assert.equal(verifiedSubject, 'subject-a');
  assert.equal(claimedSubject, 'subject-a');
  assert.equal(ownerSubject, 'subject-a');
  assert.equal(auditSubject, 'subject-a');
});

test('own membership lookup uses one verified identity across asynchronous revalidation', async () => {
  const subject = identity();
  const gate = barrier();
  const revalidation = gate.wait();
  let verifiedSubject = '';
  let queriedSubject = '';
  const tx = { identities: {
    async verifyIdentity(value: VerifiedIdentity) { verifiedSubject = value.subjectId; gate.begin(); await revalidation; },
    async listMemberships(value: string) { queriedSubject = value; return []; },
  } };
  const uow = { async transaction(work: (scope: never) => unknown) { return work(tx as never); } } as unknown as UnitOfWork;
  const service = new MembershipService(uow, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' }, {} as never);

  const pending = service.listOwnMemberships(subject);
  await gate.started;
  subject.subjectId = 'subject-b';
  gate.continue();
  await pending;

  assert.equal(verifiedSubject, 'subject-a');
  assert.equal(queriedSubject, 'subject-a');
});
