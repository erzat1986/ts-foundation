import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tenantEventSchema } from '../../packages/tenant-contracts/src/schema/event.js';

const base = { schemaVersion:1 as const, eventId:'event-a',aggregateId:'tenant-a',aggregateVersion:2,
  type:'tenant.created',payload:{ tenantId:'tenant-a' },occurredAt:'2026-11-20T00:00:00.000Z' };

test('event envelope accepts a bounded versioned domain event', () => {
  assert.equal(tenantEventSchema.parse(base).eventId,'event-a');
  assert.deepEqual(tenantEventSchema.parse({ ...base,payload:{tenantId:' tenant-a '} }).payload,{tenantId:'tenant-a'});
});

test('event envelope rejects unknown envelope fields and secret-bearing payload keys', () => {
  assert.equal(tenantEventSchema.safeParse({ ...base, actorToken:'never-public' }).success,false);
  assert.equal(tenantEventSchema.safeParse({ ...base, payload:{ tenantId:'tenant-a', nested:{ runtimeSecretRef:'secret-x' } } }).success,false);
  assert.equal(tenantEventSchema.safeParse({ ...base, payload:{ tenantId:'tenant-a', unknownFlag:true } }).success,false);
  assert.equal(tenantEventSchema.safeParse({ ...base, type:'unregistered.event' }).success,false);
  assert.equal(tenantEventSchema.safeParse({ ...base, aggregateId:'tenant-b' }).success,false);
});

test('tenant.restored only accepts the INACTIVE state emitted by the restore workflow', () => {
  const payload = { tenantId: 'tenant-a', localState: 'INACTIVE', version: 3 };
  const event = { ...base, aggregateId: 'tenant:tenant-a', type: 'tenant.restored', payload };
  assert.equal(tenantEventSchema.safeParse(event).success, true);
  assert.equal(tenantEventSchema.safeParse({ ...event, payload: { ...payload, localState: 'ACTIVE' } }).success, false);
});

test('event payload rejects non-finite numbers, excessive nesting, and oversized arrays', () => {
  assert.equal(tenantEventSchema.safeParse({ ...base, type:'tenant.provisioning-plan.updated', payload:{ tenantId:'tenant-a',version:Number.NaN } }).success,false);
  assert.equal(tenantEventSchema.safeParse({ ...base, type:'tenant.provision.completed', payload:{ tenantId:'tenant-a',planVersion:1,
    routes:Array(1_001).fill({ routeId:'r',sourceId:'s',version:1 }) } }).success,false);
  let nested: unknown='leaf';
  for (let index=0;index<10;index++) nested={ child:nested };
  assert.equal(tenantEventSchema.safeParse({ ...base, payload:{ nested } }).success,false);
});

test('event schema accepts the uppercase isolation-migration writer family with its scoped payload', () => {
  assert.equal(tenantEventSchema.safeParse({ ...base, aggregateId:'migration-a',type:'ISOLATION_MIGRATION_REQUESTED',payload:{ migrationId:'migration-a',tenantId:'tenant-a' } }).success,true);
});

test('tenant activation events require their exact lifecycle state and tenant aggregate', () => {
  const event = { ...base, type:'tenant.activated', aggregateId:'tenant:tenant-a', payload:{ tenantId:'tenant-a',localState:'ACTIVE',version:2 } };
  assert.equal(tenantEventSchema.safeParse(event).success, true);
  assert.equal(tenantEventSchema.safeParse({ ...event, payload:{ ...event.payload, localState:'INACTIVE' } }).success, false);
  assert.equal(tenantEventSchema.safeParse({ ...event, aggregateId:'tenant:tenant-b' }).success, false);
});

test('registered management and metadata events bind envelope aggregate ID to payload identity', () => {
  const metadata = { ...base, type: 'tenant.metadata.updated', aggregateId: 'tenant-a', payload: { aggregateId: 'tenant-a' } };
  assert.equal(tenantEventSchema.safeParse(metadata).success, true);
  assert.equal(tenantEventSchema.safeParse({ ...metadata, aggregateId: 'tenant-b' }).success, false);

  const admin = { ...base, type: 'administrator.update', aggregateId: 'administrator:operator-a', payload: { aggregateId: 'administrator:operator-a' } };
  assert.equal(tenantEventSchema.safeParse(admin).success, true);
  assert.equal(tenantEventSchema.safeParse({ ...admin, aggregateId: 'administrator:operator-b' }).success, false);
});

test('isolation migration events bind envelope aggregate ID to migration ID', () => {
  const event = { ...base, type: 'ISOLATION_MIGRATION_REQUESTED', aggregateId: 'migration-a',
    payload: { migrationId: 'migration-a', tenantId: 'tenant-a' } };
  assert.equal(tenantEventSchema.safeParse(event).success, true);
  assert.equal(tenantEventSchema.safeParse({ ...event, aggregateId: 'migration-b' }).success, false);
  assert.equal(tenantEventSchema.safeParse({ ...event, payload: { tenantId: 'tenant-a' } }).success, false);
  assert.equal(tenantEventSchema.safeParse({ ...event, type: 'ISOLATION_MIGRATION_BLOCKED_AUTH',
    payload: { migrationId: 'migration-a', resumeState: 'COPYING' } }).success, false);
  assert.equal(tenantEventSchema.safeParse({ ...event, type: 'ISOLATION_MIGRATION_COPYING',
    payload: { migrationId: 'migration-a', cursor: 0 } }).success, false);
});

test('provisioning resource events bind the aggregate sequence to the payload', () => {
  const payload = { workflowId:'workflow-a',tenantId:'tenant-a',planVersion:1,operationKey:'operation-a',
    step:'CREATE',status:'PENDING',sequence:2 };
  const event = { ...base, type:'tenant.provisioning-resource.intent',
    aggregateId:'provisioning-resource:workflow-a:2',payload };
  assert.equal(tenantEventSchema.safeParse(event).success,true);
  assert.equal(tenantEventSchema.safeParse({ ...event, aggregateId:'provisioning-resource:workflow-a:3' }).success,false);
});

test('controlled provisioning reconciliation events require a safe digest and bind the exact resource sequence', () => {
  const payload = { workflowId:'workflow-a',tenantId:'tenant-a',planVersion:1,operationKey:'operation-a',sequence:2,
    step:'CREATE',status:'RESOURCE_CONFIRMED',actorSubjectId:'operator-a',outcome:'CONFIRMED',evidenceDigest:'a'.repeat(64) };
  const event = { ...base,type:'tenant.provisioning-resource.reconciled',
    aggregateId:'provisioning-resource:workflow-a:2',payload };
  assert.equal(tenantEventSchema.safeParse(event).success,true);
  assert.equal(tenantEventSchema.safeParse({ ...event,aggregateId:'provisioning-resource:workflow-a:3' }).success,false);
  assert.equal(tenantEventSchema.safeParse({ ...event,payload:{ ...payload,evidenceDigest:'raw-reference' } }).success,false);
  assert.equal(tenantEventSchema.safeParse({ ...event,payload:{ ...payload,outcome:'FAILED_NO_EFFECT' } }).success,false);
  assert.equal(tenantEventSchema.safeParse({ ...event,payload:{ ...payload,evidenceRef:'incident-a' } }).success,false);
});

test('event payload registry has an exact accepted sample for every current writer family', () => {
  const move = { sourceId:'tenant-a',oldParentId:null,newParentId:'tenant-b',addedGrantScope:[],removedGrantScope:[] };
  const resource = { workflowId:'workflow-a',tenantId:'tenant-a',planVersion:1,operationKey:'operation-a',sequence:1,step:'CREATE',status:'PENDING' };
  const purge = { workflowId:'purge-a',tenantId:'tenant-a',authorizedSubjectId:'subject-a' };
  const secretTransition = { intentId:'intent-a',ownerKind:'DATASOURCE_SOURCE',ownerId:'source-a',slot:'password',state:'PREPARED',ownerVersion:0 };
  const cases: readonly [string,string,Record<string,unknown>][] = [
    ['tenant.created','tenant-a',{tenantId:'tenant-a'}],
    ['tenant.metadata.updated','tenant-a',{aggregateId:'tenant-a'}],
    ['tenant.activated','tenant:tenant-a',{tenantId:'tenant-a',localState:'ACTIVE',version:2}],
    ['tenant.deactivated','tenant:tenant-a',{tenantId:'tenant-a',localState:'INACTIVE',version:3}],
    ['tenant.closure-rebuilt','tenant-registry',{treeVersion:2}],
    ['tenant.archived','tenant:tenant-a',{tenantId:'tenant-a',localState:'ARCHIVED',version:2}],
    ['tenant.restored','tenant:tenant-a',{tenantId:'tenant-a',localState:'INACTIVE',version:3}],
    ['tenant.purge.requested','tenant:tenant-a',{tenantId:'tenant-a',localState:'PURGING',version:4,workflowId:'purge-a'}],
    ['tenant.purged','tenant:tenant-a',{tenantId:'tenant-a',workflowId:'purge-a',version:5}],
    ['tenant.subtree-moved','tenant-a',move],
    ['tenant.provisioning-plan.updated','tenant-a',{tenantId:'tenant-a',version:2}],
    ['tenant.provision.completed','tenant-a',{tenantId:'tenant-a',planVersion:2,routes:[{routeId:'route-a',sourceId:'source-a',version:1}]}],
    ['tenant.provision.handed_off','workflow-a',{workflowId:'workflow-a',tenantId:'tenant-a',authorizedSubjectId:'subject-a',handoffVersion:1}],
    ['tenant.provision.blocked_auth','workflow-a',{workflowId:'workflow-a',tenantId:'tenant-a',authorizedSubjectId:'subject-a',handoffVersion:0}],
    ...['intent','pending','create_unknown','resource_confirmed','adopted_external','migrating','migrated','verifying','verified','unknown','failed']
      .map(status => [`tenant.provisioning-resource.${status}`,`provisioning-resource:workflow-a:1`,
        { ...resource,status:status === 'intent' ? 'PENDING' : status.toUpperCase() }] as [string,string,Record<string,unknown>]),
    ['tenant.provisioning-resource.reconciled','provisioning-resource:workflow-a:1',{...resource,status:'CREATE_UNKNOWN',
      actorSubjectId:'operator-a',outcome:'UNKNOWN'}],
    ['tenant.provisioning-resource.intent','provisioning-resource:workflow-a:2',{...resource,sequence:2,step:'MIGRATE',status:'MIGRATING'}],
    ['tenant.provisioning-resource.intent','provisioning-resource:workflow-a:3',{...resource,sequence:3,step:'VERIFY',status:'VERIFYING'}],
    ['tenant.purge.recovered','purge-a',{tenantId:'tenant-a',workflowId:'purge-a',from:'UNKNOWN',step:'DATA_CLEANUP',attempt:2}],
    ['tenant.purge.step_completed','purge-a',{tenantId:'tenant-a',workflowId:'purge-a',step:'DATA_CLEANUP',nextStep:'SECRET_CLEANUP'}],
    ['tenant.purge.unknown','purge-a',{tenantId:'tenant-a',workflowId:'purge-a',step:'DATA_CLEANUP',status:'UNKNOWN'}],
    ['tenant.purge.failed','purge-a',{tenantId:'tenant-a',workflowId:'purge-a',step:'DATA_CLEANUP',status:'FAILED'}],
    ['tenant.purge.blocked_auth','purge-a',purge],
    ['config.node.created','config:tenant:tenant-a',{scope:'config:tenant:tenant-a',nodeId:'node-a',nodeType:'GROUP'}],
    ...['config.node.updated','config.value.unset','config.value.cleared','config.value.set','config.value.secret.set',
      'config.group.deleted','config.group.updated']
      .map(type => [type,'config:tenant:tenant-a',{scope:'config:tenant:tenant-a',nodeId:'node-a'}] as [string,string,Record<string,unknown>]),
    ...(['module','resource','datasource'] as const).flatMap(category => (['created','updated','deleted'] as const)
      .map(action => [`registry.${category}.${action}`,`registry:${category}`,{category:category.toUpperCase(),id:'node-a'}] as [string,string,Record<string,unknown>])),
    ...['module-route.binding.created','module-route.binding.updated','module-route.binding.disabled']
      .map(type => [type,'datasource-binding:binding-a',{tenantId:'tenant-a',bindingId:'binding-a',moduleId:'module-a',alias:'primary'}] as [string,string,Record<string,unknown>]),
    ...['third-mapping.create','third-mapping.update','third-mapping.disable']
      .map(type => [type,'third-mapping:tenant-a:system-a',{mappingId:'mapping-a',tenantId:'tenant-a',systemCode:'system-a'}] as [string,string,Record<string,unknown>]),
    ...['platform.bootstrap','administrator.grant','administrator.update','administrator.revoke','business-grant.issue','business-grant.update','business-grant.revoke',
      'identity.disable','identity.session.revoke','member.add','member.remove','member.update']
      .map(type => [type,'aggregate-a',{aggregateId:'aggregate-a'}] as [string,string,Record<string,unknown>]),
    ['secret-intent.prepare','secret-intent:intent-a',{intentId:'intent-a',ownerKind:'DATASOURCE_SOURCE',ownerId:'source-a',slot:'password',operation:'PUT'}],
    ...['prepared','write_unknown','stored','delete_unknown','store_deleted','db_committed','cleanup_pending','blocked_auth','conflict','failed','complete',
      'write-start','write-failed','cleanup-start','cleanup-retry','cleanup-no-effect','delete-failed']
      .map(action => [`secret-intent.${action}`,'secret-intent:intent-a',{
        ...secretTransition,state:action === 'write-start' ? 'WRITE_UNKNOWN' : action === 'write-failed' || action === 'delete-failed' ? 'FAILED'
          : action === 'cleanup-start' || action === 'cleanup-no-effect' ? 'CLEANUP_PENDING'
            : action === 'cleanup-retry' ? 'DELETE_UNKNOWN' : action.toUpperCase(),
      }] as [string,string,Record<string,unknown>]),
    ['ISOLATION_MIGRATION_REQUESTED','migration-a',{migrationId:'migration-a',tenantId:'tenant-a'}],
    ['ISOLATION_MIGRATION_BLOCKED_AUTH','migration-a',{migrationId:'migration-a',tenantId:'tenant-a',resumeState:'COPYING'}],
    ...['WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED','VERIFYING_TARGET','UNFREEZING','COMPLETE',
      'ROLLBACK_COPYING','ROLLBACK_VERIFYING','ROLLBACK_RESTORING','ROLLED_BACK','UNKNOWN','FAILED']
      .map(state => [`ISOLATION_MIGRATION_${state}`,'migration-a',{migrationId:'migration-a',tenantId:'tenant-a',cursor:0}] as [string,string,Record<string,unknown>]),
  ];
  for (let index=0;index<cases.length;index++) {
    const [type,aggregateId,payload] = cases[index]!;
    assert.equal(tenantEventSchema.safeParse({ ...base,eventId:`event-${index}`,aggregateId,type,payload }).success,true,type);
  }
});
