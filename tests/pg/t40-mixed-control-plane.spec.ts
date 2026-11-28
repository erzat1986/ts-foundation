import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { TenantError, TenantMoveService } from '@ts-foundation/tenant-core';
import type { TenantPurgeProviders } from '@ts-foundation/tenant-core';
import { TenantContextFactory } from '@ts-foundation/tenant-runtime-node';
import { PgAccessGrantAdministrationService, PgBusinessPermitService, PgIdentityAdministrationService, PgMembershipService, PgRoutePublisher, PgSessionIdentityAdapter, PgTenantLifecycleService } from '@ts-foundation/tenant-postgres';
import { PgSecurityChangeCoordinator } from '../../packages/tenant-postgres/src/security-change-coordinator.js';
import { TenantMovePlanHasher } from '../../packages/tenant-postgres/src/tenant-move-plan-hasher.js';
import { PgUnitOfWork } from '../../packages/tenant-postgres/src/uow.js';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('T40 mixed move, lifecycle, route publication and revocation remain fenced after permit control connection loss', { timeout: 15_000 }, async t => {
  const suffix = randomUUID().replaceAll('-', '');
  const rootId = `t40-root-${suffix}`;
  const childId = `t40-child-${suffix}`;
  const destinationId = `t40-destination-${suffix}`;
  const adminSubject = `t40-admin-${suffix}`;
  const targetSubject = `t40-target-${suffix}`;
  const moduleId = `t40-module-${suffix}`;
  const sourceId = `t40-source-${suffix}`;
  const grantId = `t40-read-${suffix}`;
  const identity = new PgSessionIdentityAdapter(fixture.pool);
  await identity.registerSubject(adminSubject);
  await identity.registerSubject(targetSubject);
  const contexts = new TenantContextFactory(identity, { async assertCanSelect() {} });
  const adminToken = await identity.issueSession(adminSubject, 60_000);
  const targetToken = await identity.issueSession(targetSubject, 60_000);
  const effectToken = await identity.issueSession(targetSubject, 60_000);
  const admin = await contexts.create(adminToken, rootId);
  const target = await contexts.create(targetToken, childId);
  const effectActor = await contexts.create(effectToken, childId);
  await fixture.pool.query(`INSERT INTO foundation.administrator(id,subject_id,scope_type,actions,is_owner,state,version)
    VALUES($1,$2,'PLATFORM',ARRAY['*'],true,'ACTIVE',1)`, [`t40-admin-grant-${suffix}`, adminSubject]);
  await fixture.pool.query(`INSERT INTO foundation.tenant(id,parent_id,name,local_state,provisioning_state,isolation_mode,version)
    VALUES($1,NULL,'root','ACTIVE','READY','SHARED',1),($2,$1,'child','ACTIVE','READY','SHARED',1),($3,NULL,'destination','ACTIVE','READY','SHARED',1)`,
    [rootId, childId, destinationId]);
  await fixture.pool.query(`INSERT INTO foundation.tenant_closure(ancestor_id,descendant_id,depth)
    VALUES($1,$1,0),($2,$2,0),($3,$3,0),($1,$2,1)`, [rootId, childId, destinationId]);
  await fixture.pool.query("INSERT INTO foundation.membership(tenant_id,subject_id,state,version) VALUES($1,$2,'ACTIVE',1)", [childId, targetSubject]);
  await fixture.pool.query(`INSERT INTO foundation.access_grant(id,subject_id,target_tenant_id,resource,actions,include_descendants,valid_from,expires_at,state,version,issued_by)
    VALUES($1,$2,$3,'reports',ARRAY['read'],false,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','ACTIVE',1,$2)`,
    [grantId, targetSubject, childId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,name,order_key,state,version,code,service_name)
    VALUES('MODULE',$1,$1,$1,'ACTIVE',1,$1,$1)`, [moduleId]);
  await fixture.pool.query(`INSERT INTO foundation.registry_node(category,id,node_type,name,order_key,state,version,adapter_type,secret_configured)
    VALUES('DATASOURCE',$1,'SOURCE',$1,$1,'ACTIVE',1,'postgres',true)`, [sourceId]);
  await fixture.pool.query(`INSERT INTO foundation.datasource_binding(id,tenant_id,module_id,alias,source_id,fallback_order,is_default,state,version)
    VALUES($1,$2,$3,'primary',$4,'TENANT_FIRST',true,'ACTIVE',1)`, [`t40-binding-${suffix}`, childId, moduleId, sourceId]);
  const publisher = new PgRoutePublisher(fixture.pool, { lockTimeoutMs: 100 });
  const routeKey = { tenantId: childId, moduleId, alias: 'primary' };
  assert.equal((await publisher.publish(admin, routeKey)).version, 1);

  let controlClient: PoolClient | undefined;
  const controlPool = new Pool({ ...fixture.pool.options, max: 1 });
  controlPool.on('connect', client => { controlClient = client; });
  t.after(() => controlPool.end());
  let resolutions = 0;
  const permits = new PgBusinessPermitService(controlPool, { lockTimeoutMs: 100, effectAdapters: [{
    providerId: `t40-provider-${suffix}`,
    async execute({ signal }) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('permit control connection was lost')), { once: true });
        setImmediate(() => controlClient!.emit('error', new Error('controlled permit control connection loss')));
      });
    },
    async resolve() { resolutions++; return 'SUCCEEDED'; },
  }] });
  const scope = { targetTenantId: childId, resource: 'reports', action: 'read' };
  const effect = await permits.runAuthorizedEffect(effectActor, scope, `t40-provider-${suffix}`);
  assert.equal(effect.status, 'UNKNOWN');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'UNKNOWN');

  const moves = new TenantMoveService({
    uow: new PgUnitOfWork(fixture.pool),
    authorization: { async checkManagement() {} },
    hasher: new TenantMovePlanHasher(),
    clock: { now: () => new Date().toISOString() },
    securityChanges: new PgSecurityChangeCoordinator(fixture.pool),
    grantExpansionApproval: { async assertGrantExpansionPreapproved() {} },
    nextId: randomUUID,
  });
  const movePlan = await moves.preview(admin, { sourceId: childId, newParentId: destinationId });
  const lifecycle = new PgTenantLifecycleService(fixture.pool, {
    retention: { async getRetentionMs() { return 0; } },
    providers: purgeProviders(),
    clock: { now: () => new Date().toISOString() },
    lockTimeoutMs: 100,
  });
  const membershipService = new PgMembershipService(fixture.pool, { lockTimeoutMs: 100 });
  const grantService = new PgAccessGrantAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  const identityAdministration = new PgIdentityAdministrationService(fixture.pool, { lockTimeoutMs: 100 });
  const outcomes = await Promise.allSettled([
    moves.execute(admin, movePlan, movePlan.planHash),
    lifecycle.deactivate(admin, rootId, 1),
    publisher.publish(admin, { ...routeKey, expectedVersion: 1 }),
    membershipService.removeMember(admin, childId, targetSubject),
    grantService.revokeGrant(admin, grantId),
    identityAdministration.revokeSession(target, effectActor.sessionRef),
  ]);

  const moveOutcome = outcomes[0]!;
  if (moveOutcome.status === 'fulfilled') {
    assert.equal(moveOutcome.value.status, 'PENDING', 'move must not complete while its descendant effect is unresolved');
  } else {
    assert.ok(moveOutcome.reason instanceof TenantError && ['CONFLICT', 'SECURITY_PENDING', 'VERSION_CONFLICT'].includes(moveOutcome.reason.code),
      'a concurrently changed control snapshot must fail with an explicit domain conflict');
  }
  assert.equal(outcomes[1]!.status, 'rejected', 'ancestor deactivation must not claim success across the unresolved effect');
  const lifecycleError = outcomes[1]!.status === 'rejected' ? outcomes[1]!.reason : undefined;
  assert.ok(lifecycleError instanceof TenantError && ['CONFLICT', 'SECURITY_PENDING'].includes(lifecycleError.code));
  const routeOutcome = outcomes[2]!;
  assert.equal(routeOutcome.status, 'fulfilled');
  assert.equal(routeOutcome.value.version, 2, 'route publication must advance its version while other control work is in flight');
  const memberOutcome = outcomes[3]!;
  const grantOutcome = outcomes[4]!;
  const sessionOutcome = outcomes[5]!;
  assert.equal(memberOutcome.status, 'fulfilled', 'membership revocation must resolve without hanging');
  assert.equal(memberOutcome.value.status, 'PENDING', 'membership revocation stays pending while its effect is unknown');
  assert.equal(grantOutcome.status, 'fulfilled', 'grant revocation must resolve without hanging');
  assert.equal(grantOutcome.value.status, 'PENDING', 'grant revocation stays pending while its effect is unknown');
  assert.equal(sessionOutcome.status, 'fulfilled', 'session revocation must resolve without hanging');
  assert.equal(sessionOutcome.value.status, 'PENDING', 'session revocation stays pending while its effect is unknown');
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'UNKNOWN');
  assert.equal((await fixture.pool.query('SELECT parent_id FROM foundation.tenant WHERE id=$1', [childId])).rows[0]!.parent_id, rootId);
  assert.equal((await fixture.pool.query('SELECT local_state FROM foundation.tenant WHERE id=$1', [rootId])).rows[0]!.local_state, 'ACTIVE');

  assert.equal((await permits.reconcileEffect(effect.effectId)).status, 'SUCCEEDED');
  assert.equal(resolutions, 1);
  assert.equal((await identityAdministration.resumeRevokeSession(target, sessionOutcome.value.intentId!)).status, 'COMPLETE');
  assert.equal((await grantService.resumeRevokeGrant(admin, grantOutcome.value.intentId!)).status, 'COMPLETE');
  assert.equal((await membershipService.resumeRemoveMember(admin, memberOutcome.value.intentId!)).status, 'COMPLETE');
  if (moveOutcome.status === 'fulfilled' && moveOutcome.value.status === 'PENDING') {
    try {
      const resumedMove = await moves.resume(admin, moveOutcome.value.intentId);
      assert.equal(resumedMove.status, 'COMPLETE');
    } catch (error) {
      assert.ok(error instanceof TenantError && error.code === 'VERSION_CONFLICT', 'a changed grant snapshot must produce an explicit conflict');
    }
  }
  const deactivated = await lifecycle.deactivate(admin, rootId, 1);
  assert.equal(deactivated.localState, 'INACTIVE');
  await assert.rejects(permits.runAuthorizedOperation(effectActor, scope, 'READ', async () => assert.fail('revoked session/membership/grant must not retain the old permit'),
    { route: { moduleId, alias: 'primary', expectedVersion: 2 } }), /UNAUTHENTICATED|FORBIDDEN/);
  const movedParent = (await fixture.pool.query('SELECT parent_id FROM foundation.tenant WHERE id=$1', [childId])).rows[0]!.parent_id;
  assert.ok([rootId, destinationId].includes(movedParent));
  assert.equal((await fixture.pool.query('SELECT r.version::int AS version FROM foundation.data_route r JOIN foundation.datasource_binding b ON b.id=r.binding_id WHERE b.tenant_id=$1 AND b.id=$2',
    [childId, `t40-binding-${suffix}`])).rows[0]!.version, 2);
  assert.equal((await fixture.pool.query('SELECT state FROM foundation.security_effect WHERE id=$1', [effect.effectId])).rows[0]!.state, 'SUCCEEDED');
});

function purgeProviders(): TenantPurgeProviders {
  return {
    moduleHooks: { async lookup() { return { status: 'NOT_FOUND' }; }, async execute(_actor, _workflow, stepKey) { return { status: 'CONFIRMED', receiptReference: `module:${stepKey}` }; } },
    dataCleanup: { async lookup() { return { status: 'NOT_FOUND' }; }, async execute() { return { status: 'CONFIRMED', receiptReference: 'data' }; } },
    secretCleanup: { async lookup() { return { status: 'NOT_FOUND' }; }, async execute() { return { status: 'CONFIRMED', receiptReference: 'secret' }; } },
    dataProviderId: 't40-data',
    secretProviderId: 't40-secret',
  };
}
