import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgBusinessPermitService, PgTenantLifecycleService } from '@ts-foundation/tenant-postgres';
import type { TenantPurgeProviders } from '@ts-foundation/tenant-core';
import { PgSecurityBarrier } from '../../packages/tenant-postgres/src/security-barrier.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());
const isolatedEffectGrantIds: string[] = [];
afterEach(async () => {
  if (isolatedEffectGrantIds.length === 0) return;
  await fixture.pool.query('DELETE FROM foundation.access_grant WHERE id=ANY($1::text[])', [isolatedEffectGrantIds.splice(0)]);
});

const subjectId = `business-subject-${randomUUID()}`;
await fixture.pool.query('INSERT INTO foundation.identity_subject(id) VALUES($1)', [subjectId]);
const session = (await fixture.pool.query<{ id: string }>(
  "INSERT INTO foundation.identity_session(subject_id,token_hash,expires_at,session_version) VALUES($1,$2,clock_timestamp()+interval '1 hour',1) RETURNING id::text AS id",
  [subjectId, randomUUID().replaceAll('-', '').padEnd(64, 'a')],
)).rows[0]!;
const identity = { subjectId, sessionRef: session.id, identityVersion: 1, verifiedAt: new Date().toISOString() };
const factory = new TenantContextFactory({ async verify() { return identity; } }, { async assertCanSelect() {} });
const actor = await factory.create('test-credential', 'grant-child');
const barrier = new PgSecurityBarrier(fixture.pool, { lockTimeoutMs: 1000 });
const permits = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000 });

test('business permit facade validates pools, options, and complete provider adapter shapes', () => {
  assert.throws(() => new PgBusinessPermitService(null as never), /INVALID_INPUT/);
  assert.throws(() => new PgBusinessPermitService(fixture.pool, null as never), /INVALID_INPUT/);
  assert.throws(() => new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 0 }), /INVALID_INPUT/);
  for (const adapter of [null, {}, { providerId: 'provider', execute() {} },
    { providerId: 'invalid provider', async execute() {}, async resolve() {} }]) {
    assert.throws(() => new PgBusinessPermitService(fixture.pool, { effectAdapters: [adapter] as never }), /INVALID_INPUT/);
  }
  assert.doesNotThrow(() => new PgBusinessPermitService(fixture.pool, {
    effectAdapters: [{ providerId: 'provider', async execute() { return { receiptReference: 'r' }; }, async resolve() { return 'SUCCEEDED' as const; } }],
  }));
});

await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES ('grant-root','root','ACTIVE','READY','SHARED',1),('grant-child','child','ACTIVE','READY','SHARED',1),('grant-other','other','ACTIVE','READY','SHARED',1)");
await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES ('grant-root','grant-root',0),('grant-child','grant-child',0),('grant-root','grant-child',1),('grant-other','grant-other',0)");
await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('grant-child',$1,'ACTIVE',1)", [subjectId]);

async function addGrant(options: { id: string; target: string; actions?: string[]; descendants?: boolean; expires?: string; state?: 'ACTIVE' | 'REVOKED' }) {
  await fixture.pool.query(
    'INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$2)',
    [options.id, subjectId, options.target, 'reports', options.actions ?? ['read'], options.descendants ?? false,
      new Date(Date.now() - 60_000), options.expires ?? new Date(Date.now() + 60_000), options.state ?? 'ACTIVE'],
  );
}

test('PostgreSQL permit uses current identity, effective ancestors, exact action and active unexpired grants', async () => {
  await addGrant({ id: 'grant-no-descendants', target: 'grant-root' });
  const scope = { targetTenantId: 'grant-child', resource: 'reports', action: 'read' };
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
  await fixture.pool.query("UPDATE foundation.access_grant SET include_descendants=true WHERE id='grant-no-descendants'");
  let successfulEffectId = '';
  const result = await permits.runAuthorizedOperation(actor, scope, 'READ', async permit => {
    successfulEffectId = permit.effectId;
    assert.equal(permit.signal.aborted, false);
    return 'business-result';
  });
  assert.equal(result, 'business-result');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [successfulEffectId])).rows[0]!.state, 'SUCCEEDED');
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('grant-other',$1,'ACTIVE',1)", [subjectId]);
  await addGrant({ id: 'write-uncertain-grant', target: 'grant-other', actions: ['write'] });
  const uncertainScope = { targetTenantId: 'grant-other', resource: 'reports', action: 'write' };
  const singleConnectionPool = new Pool({ ...fixture.pool.options, max: 1, connectionTimeoutMillis: 1000 });
  try {
    const singleConnectionPermits = new PgBusinessPermitService(singleConnectionPool, { lockTimeoutMs: 1000 });
    let unknownEffectId = '';
    await assert.rejects(singleConnectionPermits.runAuthorizedOperation(actor, uncertainScope, 'WRITE', async permit => {
      unknownEffectId = permit.effectId;
      throw new Error('external outcome not confirmed');
    }), /external outcome not confirmed/);
    assert.equal((await singleConnectionPool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [unknownEffectId])).rows[0]!.state, 'UNKNOWN');
  } finally { await singleConnectionPool.end(); }
  let unsupportedOperationCalled = false;
  await assert.rejects(Reflect.apply(permits.runAuthorizedOperation, permits, [actor, scope, 'EFFECT', async () => {
    unsupportedOperationCalled = true;
  }]), /INVALID_INPUT/);
  assert.equal(unsupportedOperationCalled, false);

  const write = { ...scope, action: 'write' };
  await assert.rejects(permits.runAuthorizedOperation(actor, write, 'WRITE', async () => 'unreachable'), /FORBIDDEN/);
  await barrier.prepare(actor, { kind: 'GRANT', targetId: 'grant-no-descendants', expectedVersion: 1 }, async () => {});
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='INACTIVE' WHERE id='grant-root'");
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
});

test('business permits remain blocked while an ancestor tenant is not READY', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const parentId = `permit-parent-${suffix}`;
  const childId = `permit-child-${suffix}`;
  const grantId = `permit-parent-unready-${suffix}`;
  isolatedEffectGrantIds.push(grantId);
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES($1,'parent','INACTIVE','PROVISIONING','SHARED',1),($2,'child','ACTIVE','READY','SHARED',1)", [parentId,childId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0),($2,$2,0),($1,$2,1)', [parentId,childId]);
  await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [childId,subjectId]);
  const scopedActor = await factory.create('test-credential',childId);
  await addGrant({ id: grantId, target: childId });
  let callbackCalled = false;
  await assert.rejects(permits.runAuthorizedOperation(scopedActor,
    { targetTenantId: childId, resource: 'reports', action: 'read' }, 'READ', async () => {
      callbackCalled = true;
      return 'must-not-run';
    }), /FORBIDDEN/);
  assert.equal(callbackCalled, false);
});

test('T10 tenant lifecycle management does not imply business data permissions', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `t10-managed-${suffix}`;
  const grantId = `t10-read-${suffix}`;
  isolatedEffectGrantIds.push(grantId);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'T10 managed','ACTIVE','READY','SHARED',1)`, [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [tenantId, subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,scope_tenant_id,actions,is_owner,state,version)
    VALUES($1,$2,'SUBTREE',$3,ARRAY['tenant:deactivate','tenant:activate'],false,'ACTIVE',1)`, [`t10-manager-${suffix}`, subjectId, tenantId]);

  const managementActor = await factory.create('test-credential', tenantId);
  const purgeProvider = {
    async lookup() { return { status: 'UNKNOWN' as const }; },
    async execute() { return { status: 'UNKNOWN' as const }; },
  };
  const providers: TenantPurgeProviders = {
    moduleHooks: purgeProvider,
    dataCleanup: purgeProvider,
    secretCleanup: purgeProvider,
    dataProviderId: 't10-data',
    secretProviderId: 't10-secret',
  };
  const lifecycle = new PgTenantLifecycleService(fixture.pool, {
    retention: { async getRetentionMs() { return 0; } },
    providers,
    clock: { now: () => new Date().toISOString() },
  });
  const deactivated = await lifecycle.deactivate(managementActor, tenantId, 1, `t10-deactivate-${suffix}`);
  assert.equal(deactivated.localState, 'INACTIVE');
  const activated = await lifecycle.activate(managementActor, tenantId, deactivated.version, `t10-activate-${suffix}`);
  assert.equal(activated.localState, 'ACTIVE');

  const scope = { targetTenantId: tenantId, resource: 'reports', action: 'read' };
  let callbackCount = 0;
  await assert.rejects(permits.runAuthorizedOperation(managementActor, scope, 'READ', async () => {
    callbackCount += 1;
    return 'must-not-run-without-a-business-grant';
  }), /FORBIDDEN/);
  assert.equal(callbackCount, 0);

  await fixture.pool.query(`INSERT INTO foundation.access_grant
    (id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by)
    VALUES($1,$2,$3,'reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)`,
  [grantId, subjectId, tenantId]);
  assert.equal(await permits.runAuthorizedOperation(managementActor, scope, 'READ', async () => {
    callbackCount += 1;
    return 'read-authorized';
  }), 'read-authorized');
  await assert.rejects(permits.runAuthorizedOperation(managementActor,
    { ...scope, action: 'write' }, 'WRITE', async () => {
      callbackCount += 1;
      return 'must-not-run-with-read-only-grant';
    }), /FORBIDDEN/);
  assert.equal(callbackCount, 1);
});

test('T20 a registered MENU resource does not grant business execution permission', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const tenantId = `t20-menu-tenant-${suffix}`;
  const menuId = `t20-menu-${suffix}`;
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,'T20 menu tenant','ACTIVE','READY','SHARED',1)`, [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES($1,$1,0)', [tenantId]);
  await fixture.pool.query('INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,\'ACTIVE\',1)', [tenantId, subjectId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node
    (category,id,name,order_key,state,version,code,client_type,res_type,page_path)
    VALUES('RESOURCE',$1,'Reports menu','reports','ACTIVE',1,'reports','web','MENU','/reports')`, [menuId]);

  const scopedActor = await factory.create('test-credential', tenantId);
  const grants = await fixture.pool.query(`SELECT 1 FROM foundation.access_grant
    WHERE subject_id=$1 AND target_tenant_id=$2 AND resource='reports' AND state='ACTIVE'`, [subjectId, tenantId]);
  assert.equal(grants.rowCount, 0);
  let callbackCalled = false;
  await assert.rejects(permits.runAuthorizedOperation(scopedActor,
    { targetTenantId: tenantId, resource: 'reports', action: 'read' }, 'READ', async () => {
      callbackCalled = true;
      return 'menu-must-not-authorize-business-execution';
    }), /FORBIDDEN/);
  assert.equal(callbackCalled, false);
});

test('external effect remains UNKNOWN until its registered provider proves an outcome, without replaying execution', async () => {
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE' WHERE id='grant-root'");
  await addGrant({ id: 'effect-grant', target: 'grant-child' });
  let resolved: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  let executions = 0;
  let lookups = 0;
  const service = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId: 'test-provider',
      async execute({ effectId }) {
        executions++;
        return { receiptReference: `receipt:${effectId}` };
      },
      async resolve() { lookups++; return resolved; },
    }],
  });
  const pending = await service.runAuthorizedEffect(actor, { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, 'test-provider');
  assert.equal(pending.status, 'UNKNOWN');
  assert.equal(executions, 1);
  assert.equal(lookups, 1);
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'grant-child', expectedVersion: 1 }, async () => {});
  let mutated = false;
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => { mutated = true; }), 'PENDING');
  assert.equal(mutated, false);

  resolved = 'SUCCEEDED';
  assert.equal((await service.reconcileEffect(pending.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  assert.equal(lookups, 2);
  assert.equal((await fixture.pool.query('SELECT state,provider_id,receipt_reference FROM foundation.security_effect WHERE id=$1', [pending.effectId])).rows[0]!.state, 'SUCCEEDED');
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => { mutated = true; }), 'COMPLETE');
  assert.equal(mutated, true);
  assert.equal((await service.reconcileEffect(pending.effectId)).status, 'SUCCEEDED');
  assert.equal(lookups, 2);
});

test('external effect rejects unregistered providers and leaves unprovable outcomes UNKNOWN', async () => {
  const scope = { targetTenantId: 'grant-child', resource: 'reports', action: 'read' };
  let executions = 0;
  const noProviders = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000 });
  await assert.rejects(noProviders.runAuthorizedEffect(actor, scope, 'missing-provider'), /INVALID_INPUT/);
  assert.equal(executions, 0);

  const service = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId: 'uncertain-provider',
      async execute() { executions++; throw new Error('provider timeout'); },
      async resolve() { return 'UNKNOWN'; },
    }],
  });
  const effect = await service.runAuthorizedEffect(actor, scope, 'uncertain-provider');
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal(executions, 1);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'UNKNOWN');
  assert.equal((await service.reconcileEffect(effect.effectId)).status, 'UNKNOWN');
  assert.equal(executions, 1);
});

test('business permit operations reject explicit null options with a typed input error', async () => {
  const service = new PgBusinessPermitService(fixture.pool);
  const scope = { targetTenantId: 'grant-child', resource: 'reports', action: 'read' };
  await assert.rejects(service.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable', null as never), /INVALID_INPUT/);
  await assert.rejects(service.runAuthorizedEffect(actor, scope, 'provider', null as never), /INVALID_INPUT/);
});

test('reconciliation maps malformed adapter resolutions to UNKNOWN before database update', async () => {
  const providerId = `invalid-resolution-${randomUUID()}`;
  const service = new PgBusinessPermitService(fixture.pool, { effectAdapters: [{
    providerId,
    async execute() { throw new Error('no execution expected'); },
    async resolve() { return 'UNRECOGNIZED' as never; },
  }] });
  const effect = await service.runAuthorizedEffect(actor,
    { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, providerId);
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal((await service.reconcileEffect(effect.effectId)).status, 'UNKNOWN');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]?.state, 'UNKNOWN');
});

test('M05e missing receipt and failed provider lookup remain UNKNOWN without replay', async () => {
  const grantId = `empty-receipt-grant-${randomUUID()}`;
  await addGrant({ id: grantId, target: 'grant-child' });
  isolatedEffectGrantIds.push(grantId);
  const providerId = `empty-receipt-${randomUUID()}`;
  let executions = 0;
  let lookups = 0;
  const service = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId,
      async execute() { executions++; return { receiptReference: '' }; },
      async resolve(_effectId, receiptReference) {
        lookups++;
        assert.equal(receiptReference, null);
        throw new Error('provider-lookup-unavailable');
      },
    }],
  });
  const effect = await service.runAuthorizedEffect(actor,
    { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, providerId);
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal(executions, 1);
  assert.equal(lookups, 0);
  assert.equal((await fixture.pool.query('SELECT state,receipt_reference FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'UNKNOWN');
  assert.equal((await fixture.pool.query('SELECT receipt_reference FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.receipt_reference, null);
  assert.equal((await service.reconcileEffect(effect.effectId)).status, 'UNKNOWN');
  assert.equal(lookups, 1);
  assert.equal(executions, 1);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'UNKNOWN');
});

test('M05e reconciliation without its registered provider preserves UNKNOWN until the adapter returns', async () => {
  const grantId = `offline-provider-grant-${randomUUID()}`;
  await addGrant({ id: grantId, target: 'grant-child' });
  isolatedEffectGrantIds.push(grantId);
  const providerId = `offline-provider-${randomUUID()}`;
  let executions = 0;
  let lookups = 0;
  let resolution: 'SUCCEEDED' | 'UNKNOWN' = 'UNKNOWN';
  const registered = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId,
      async execute() { executions++; return { receiptReference: 'offline-provider-receipt' }; },
      async resolve() { lookups++; return resolution; },
    }],
  });
  const effect = await registered.runAuthorizedEffect(actor,
    { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, providerId);
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal(executions, 1);

  const adapterUnavailable = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000 });
  assert.equal((await adapterUnavailable.reconcileEffect(effect.effectId)).status, 'UNKNOWN');
  assert.equal(lookups, 1);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'UNKNOWN');

  resolution = 'SUCCEEDED';
  assert.equal((await registered.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(executions, 1);
  assert.equal(lookups, 2);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'SUCCEEDED');
});

test('M19 rejects malformed provider receipts without invoking accessor properties', async () => {
  const grantId = `malformed-receipt-grant-${randomUUID()}`;
  await addGrant({ id: grantId, target: 'grant-child' });
  isolatedEffectGrantIds.push(grantId);
  const providerId = `malformed-receipt-${randomUUID()}`;
  let getterCalls = 0;
  let resolveCalls = 0;
  const malformed = Object.defineProperty({}, 'receiptReference', {
    enumerable: true,
    get() { getterCalls += 1; return 'must-not-be-read'; },
  });
  const service = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId,
      async execute() { return malformed as never; },
      async resolve() { resolveCalls += 1; return 'SUCCEEDED'; },
    }],
  });

  const effect = await service.runAuthorizedEffect(actor,
    { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, providerId);
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal(getterCalls, 0);
  assert.equal(resolveCalls, 0);
  const persisted = await fixture.pool.query<{ state: string; receipt_reference: string | null }>(
    'SELECT state,receipt_reference FROM foundation.security_effect WHERE id=$1', [effect.effectId]);
  assert.deepEqual(persisted.rows[0], { state: 'UNKNOWN', receipt_reference: null });
});

test('M05e concurrent reconciliation converges on the provider terminal result', async () => {
  const grantId = `concurrent-reconcile-grant-${randomUUID()}`;
  await addGrant({ id: grantId, target: 'grant-child' });
  isolatedEffectGrantIds.push(grantId);
  const providerId = `concurrent-reconcile-${randomUUID()}`;
  let executions = 0;
  let lookups = 0;
  let concurrentLookups = 0;
  let markBothStarted!: () => void;
  const bothStarted = new Promise<void>(resolve => { markBothStarted = resolve; });
  let releaseLookup!: (result: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN') => void;
  const gatedResult = new Promise<'SUCCEEDED' | 'FAILED' | 'UNKNOWN'>(resolve => { releaseLookup = resolve; });
  const service = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId,
      async execute() { executions++; return { receiptReference: 'stable-provider-receipt' }; },
      async resolve() {
        lookups++;
        if (lookups === 1) return 'UNKNOWN';
        concurrentLookups++;
        if (concurrentLookups === 2) markBothStarted();
        return gatedResult;
      },
    }],
  });
  const effect = await service.runAuthorizedEffect(actor,
    { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, providerId);
  assert.equal(effect.status, 'UNKNOWN');
  const first = service.reconcileEffect(effect.effectId);
  const second = service.reconcileEffect(effect.effectId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2000); });
  const bothReachedProvider = await Promise.race([bothStarted.then(() => true), timeout]);
  if (timer) clearTimeout(timer);
  if (!bothReachedProvider) {
    releaseLookup('UNKNOWN');
    await Promise.all([first, second]);
    assert.fail('both concurrent reconcile calls must reach provider resolve');
  }
  releaseLookup('SUCCEEDED');
  const outcomes = await Promise.all([first, second]);
  assert.deepEqual(outcomes.map(result => result.status), ['SUCCEEDED', 'SUCCEEDED']);
  assert.equal(executions, 1);
  assert.equal(lookups, 3);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'SUCCEEDED');
});

test('M05e FAILED terminal reconciliation is idempotent and does not re-query the provider', async () => {
  const grantId = `failed-reconcile-grant-${randomUUID()}`;
  await addGrant({ id: grantId, target: 'grant-child' });
  isolatedEffectGrantIds.push(grantId);
  const providerId = `failed-reconcile-${randomUUID()}`;
  let executions = 0;
  let lookups = 0;
  const service = new PgBusinessPermitService(fixture.pool, {
    lockTimeoutMs: 1000,
    effectAdapters: [{
      providerId,
      async execute() { executions++; return { receiptReference: 'provider-confirmed-failure' }; },
      async resolve() { lookups++; return 'FAILED'; },
    }],
  });
  const effect = await service.runAuthorizedEffect(actor,
    { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, providerId);
  assert.equal(effect.status, 'FAILED');
  assert.equal((await service.reconcileEffect(effect.effectId)).status, 'FAILED');
  assert.equal((await service.reconcileEffect(effect.effectId)).status, 'FAILED');
  assert.equal(executions, 1);
  assert.equal(lookups, 1);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'FAILED');
});

test('permit cleanup failure preserves the operation error and exposes the effect id', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  let effectId = '';
  pool.on('connect', client => {
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (typeof args[0] === 'string' && args[0].includes("SET state='UNKNOWN'")) {
        return Promise.reject(new Error('injected-unknown-write-failure'));
      }
      return Reflect.apply(target, self, args);
    } });
  });
  try {
    const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000 });
    await assert.rejects(service.runAuthorizedOperation(actor,
      { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, 'READ', async permit => {
        effectId = permit.effectId;
        throw new Error('original-operation-failure');
      }), (error: unknown) => {
        const messages: string[] = [];
        const collect = (value: unknown): void => {
          if (value instanceof AggregateError) value.errors.forEach(collect);
          else if (value instanceof Error) messages.push(value.message);
        };
        collect(error);
        return messages.includes('original-operation-failure') && messages.includes('injected-unknown-write-failure');
      });
    assert.ok(effectId);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM foundation.security_effect WHERE id=$1', [effectId])).rows[0]!.count, 1);
  } finally { await pool.end(); }
});

test('release failure after confirmed operation retains the successful effect outcome', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 1 });
  let effectId = '';
  pool.on('connect', client => {
    client.query = new Proxy(client.query, { apply(target, self, args) {
      if (typeof args[0] === 'string' && args[0].includes('pg_advisory_unlock_shared')) {
        return Promise.reject(new Error('injected-release-failure'));
      }
      return Reflect.apply(target, self, args);
    } });
  });
  try {
    const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000 });
    await assert.rejects(service.runAuthorizedOperation(actor,
      { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, 'READ', async permit => {
        effectId = permit.effectId;
        return 'already-completed';
      }), /injected-release-failure/);
    assert.equal((await pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effectId])).rows[0]!.state, 'SUCCEEDED');
  } finally { await pool.end(); }
});

test('completion acknowledgement loss returns only the independently confirmed durable success', async () => {
  const pool = new Pool({ ...fixture.pool.options, max: 2 });
  let effectId = '';
  pool.on('connect', client => {
    client.query = new Proxy(client.query, { apply(target, self, args) {
      const sql = args[0];
      if (typeof sql === 'string' && sql.includes("UPDATE foundation.security_effect SET state='SUCCEEDED'")) {
        return Reflect.apply(target, self, args).then(() => Promise.reject(new Error('injected-completion-ack-loss')));
      }
      return Reflect.apply(target, self, args);
    } });
  });
  try {
    const service = new PgBusinessPermitService(pool, { lockTimeoutMs: 1000 });
    let executions = 0;
    const value = await service.runAuthorizedOperation(actor,
      { targetTenantId: 'grant-child', resource: 'reports', action: 'read' }, 'READ', async permit => {
        effectId = permit.effectId;
        executions += 1;
        return 'durably-finished';
      });
    assert.equal(value, 'durably-finished');
    assert.equal(executions, 1);
    assert.equal((await pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effectId])).rows[0]!.state, 'SUCCEEDED');
  } finally { await pool.end(); }
});

test('operation deadline aborts cooperatively but keeps the permit until the callback settles', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES('deadline-tenant','deadline','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('deadline-tenant','deadline-tenant',0)");
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('deadline-tenant',$1,'ACTIVE',1)", [subjectId]);
  await addGrant({ id: 'deadline-grant', target: 'deadline-tenant', actions: ['write'] });
  const deadlineService = new PgBusinessPermitService(fixture.pool, { lockTimeoutMs: 1000 });
  let entered!: () => void; let settle!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { settle = resolve; });
  let effectId = '';
  let seenSignal!: AbortSignal;
  const running = deadlineService.runAuthorizedOperation(actor,
    { targetTenantId: 'deadline-tenant', resource: 'reports', action: 'write' }, 'WRITE', async permit => {
      effectId = permit.effectId; seenSignal = permit.signal; entered(); await held; return 'late-result';
    }, { timeoutMs: 20 });
  await started;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(seenSignal.aborted, true);
  const ticket = await barrier.prepare(actor, { kind: 'TENANT', targetId: 'deadline-tenant', expectedVersion: 1 }, async () => {});
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => {}), 'PENDING');
  settle();
  assert.equal(await running, 'late-result');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effectId])).rows[0]!.state, 'SUCCEEDED');
  assert.equal(await barrier.finish(actor, ticket.id, async () => {}, async () => {}), 'COMPLETE');
});

test('caller cancellation during permit acquisition never invokes the operation callback', async () => {
  await fixture.pool.query("INSERT INTO foundation.tenant(id,name,local_state,provisioning_state,isolation_mode,version) VALUES('cancel-tenant','cancel','ACTIVE','READY','SHARED',1)");
  await fixture.pool.query("INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth) VALUES('cancel-tenant','cancel-tenant',0)");
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES('cancel-tenant',$1,'ACTIVE',1)", [subjectId]);
  await addGrant({ id: 'cancel-grant', target: 'cancel-tenant', actions: ['write'] });
  let connectEntered!: () => void; let continueConnect!: () => void;
  const entered = new Promise<void>(resolve => { connectEntered = resolve; });
  const gate = new Promise<void>(resolve => { continueConnect = resolve; });
  const delayedPool = new Proxy(fixture.pool, { get(target, key, receiver) {
    if (key === 'connect') return async () => { connectEntered(); await gate; return target.connect(); };
    const value = Reflect.get(target, key, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = new PgBusinessPermitService(delayedPool, { lockTimeoutMs: 1000 });
  const controller = new AbortController();
  let callbackCalled = false;
  const operation = service.runAuthorizedOperation(actor,
    { targetTenantId: 'cancel-tenant', resource: 'reports', action: 'write' }, 'WRITE', async () => {
      callbackCalled = true; return 'must-not-run';
    }, { signal: controller.signal });
  await entered;
  controller.abort(new Error('caller-cancelled-during-acquire'));
  continueConnect();
  await assert.rejects(operation, /UNKNOWN_EFFECT/);
  assert.equal(callbackCalled, false);
  assert.equal((await fixture.pool.query("SELECT state FROM foundation.security_effect WHERE target_tenant_id='cancel-tenant'")).rows[0]!.state, 'FAILED');
});

test('PostgreSQL permit rejects revoked, expired, unrelated-tenant and invalid-session grants', async () => {
  await fixture.pool.query("UPDATE foundation.tenant SET local_state='ACTIVE' WHERE id='grant-root'");
  await fixture.pool.query("UPDATE foundation.access_grant SET state='REVOKED' WHERE id IN ('grant-no-descendants','effect-grant')");
  await addGrant({ id: 'grant-revoked', target: 'grant-child', state: 'REVOKED' });
  await addGrant({ id: 'grant-expired', target: 'grant-child', expires: new Date(Date.now() - 1).toISOString() });
  await addGrant({ id: 'grant-other-tenant', target: 'grant-other' });
  const scope = { targetTenantId: 'grant-child', resource: 'reports', action: 'read' };
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
  await addGrant({ id: 'grant-active', target: 'grant-child' });
  assert.equal(await permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'exact-target'), 'exact-target');
  await fixture.pool.query("UPDATE foundation.membership SET state='REVOKED',version=version+1 WHERE tenant_id='grant-child' AND subject_id=$1", [subjectId]);
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /FORBIDDEN/);
  await fixture.pool.query('UPDATE foundation.identity_subject SET enabled=false WHERE id=$1', [subjectId]);
  await assert.rejects(permits.runAuthorizedOperation(actor, scope, 'READ', async () => 'unreachable'), /UNAUTHENTICATED/);
});
