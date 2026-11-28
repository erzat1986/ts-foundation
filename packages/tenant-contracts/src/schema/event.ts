import { z } from 'zod';

const identifier = z.string().trim().min(1).max(200);
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const safePayload = z.custom<Readonly<Record<string, unknown>>>(value => isSafePayload(value));
const tenantState = z.enum(['INACTIVE','ACTIVE','ARCHIVED','PURGING','PURGED']);
const tenantScope = z.string().regex(/^config:(platform|tenant:.+)$/).max(240);
const moveGrant = z.strictObject({ grantId:identifier,subjectId:identifier,resource:identifier,action:identifier,movedTarget:identifier });
const provisioningResourcePayload = z.strictObject({ workflowId:identifier,tenantId:identifier,planVersion:version,
  operationKey:identifier,sequence:version,step:z.enum(['CREATE','ADOPT','MIGRATE','VERIFY']),status:z.enum(['PENDING','CREATE_UNKNOWN',
    'RESOURCE_CONFIRMED','ADOPTED_EXTERNAL','MIGRATING','MIGRATED','VERIFYING','VERIFIED','UNKNOWN','FAILED']) });
const provisioningReconciledPayload = provisioningResourcePayload.extend({ actorSubjectId:identifier,
  outcome:z.enum(['CONFIRMED','FAILED_NO_EFFECT','UNKNOWN']), evidenceDigest:z.string().regex(/^[a-f0-9]{64}$/).optional() });
const purgeStep = z.enum(['MODULE_HOOKS','DATA_CLEANUP','SECRET_CLEANUP','TOMBSTONE','COMPLETE']);
const secretIntentTransitionPayload = z.strictObject({ intentId:identifier,ownerKind:z.enum(['THIRD_PARTY_MAPPING','DATASOURCE_SOURCE']),
  ownerId:identifier,slot:identifier,state:z.enum(['PREPARED','WRITE_UNKNOWN','STORED','DELETE_UNKNOWN','STORE_DELETED',
  'DB_COMMITTED','CLEANUP_PENDING','BLOCKED_AUTH','CONFLICT','FAILED','COMPLETE']),ownerVersion:z.number().int().nonnegative() });
const isolationState = z.enum(['REQUESTED','WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED','VERIFYING_TARGET',
  'UNFREEZING','COMPLETE','ROLLBACK_COPYING','ROLLBACK_VERIFYING','ROLLBACK_RESTORING','ROLLED_BACK','UNKNOWN','FAILED']);

const eventPayloadSchemas = new Map<string,z.ZodType>([
  ['tenant.created',z.strictObject({ tenantId:identifier })],
  ['tenant.metadata.updated',z.strictObject({ aggregateId:identifier })],
  ['tenant.closure-rebuilt',z.strictObject({ treeVersion:version })],
  ['tenant.activated',z.strictObject({ tenantId:identifier,localState:z.literal('ACTIVE'),version })],
  ['tenant.deactivated',z.strictObject({ tenantId:identifier,localState:z.literal('INACTIVE'),version })],
  ['tenant.archived',z.strictObject({ tenantId:identifier,localState:tenantState,version,workflowId:identifier.optional() })],
  ['tenant.restored',z.strictObject({ tenantId:identifier,localState:z.literal('INACTIVE'),version,workflowId:identifier.optional() })],
  ['tenant.purge.requested',z.strictObject({ tenantId:identifier,localState:tenantState,version,workflowId:identifier.optional() })],
  ['tenant.purged',z.strictObject({ tenantId:identifier,workflowId:identifier,version })],
  ['tenant.subtree-moved',z.strictObject({ sourceId:identifier,oldParentId:identifier.nullable(),newParentId:identifier.nullable(),
    addedGrantScope:z.array(moveGrant).max(50_000),removedGrantScope:z.array(moveGrant).max(50_000) })],
  ['tenant.provisioning-plan.updated',z.strictObject({ tenantId:identifier,version })],
  ['tenant.provision.completed',z.strictObject({ tenantId:identifier,planVersion:version,
    routes:z.array(z.strictObject({ routeId:identifier,sourceId:identifier,version })).max(1_000) })],
  ['tenant.provision.handed_off',z.strictObject({ workflowId:identifier,tenantId:identifier,authorizedSubjectId:identifier,handoffVersion:version })],
  ['tenant.provision.blocked_auth',z.strictObject({ workflowId:identifier,tenantId:identifier,authorizedSubjectId:identifier,handoffVersion:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) })],
  ['tenant.provisioning-resource.intent',provisioningResourcePayload],
  ...['pending','create_unknown','resource_confirmed','adopted_external','migrating','migrated','verifying','verified','unknown','failed']
    .map(status => [`tenant.provisioning-resource.${status}`,provisioningResourcePayload] as const),
  ['tenant.provisioning-resource.reconciled',provisioningReconciledPayload],
  ['tenant.purge.recovered',z.strictObject({ tenantId:identifier,workflowId:identifier,from:z.enum(['PENDING','UNKNOWN','FAILED','BLOCKED_AUTH']),step:purgeStep,attempt:z.number().int().positive() })],
  ['tenant.purge.step_completed',z.strictObject({ tenantId:identifier,workflowId:identifier,step:purgeStep,nextStep:purgeStep })],
  ['tenant.purge.unknown',z.strictObject({ tenantId:identifier,workflowId:identifier,step:purgeStep,status:z.literal('UNKNOWN') })],
  ['tenant.purge.failed',z.strictObject({ tenantId:identifier,workflowId:identifier,step:purgeStep,status:z.literal('FAILED') })],
  ['tenant.purge.blocked_auth',z.strictObject({ workflowId:identifier,tenantId:identifier,authorizedSubjectId:identifier })],
  ['config.node.created',z.strictObject({ scope:tenantScope,nodeId:identifier,nodeType:z.enum(['GROUP','VALUE']) })],
  ...['config.node.updated','config.value.unset','config.value.cleared','config.value.set','config.value.secret.set','config.group.deleted','config.group.updated']
    .map(type => [type,z.strictObject({ scope:tenantScope,nodeId:identifier })] as const),
  ...(['module','resource','datasource'] as const).flatMap(category =>
    (['created','updated','deleted'] as const).map(action => [`registry.${category}.${action}`,z.strictObject({ category:z.enum(['MODULE','RESOURCE','DATASOURCE']),id:identifier })] as const)),
  ...['module-route.binding.created','module-route.binding.updated','module-route.binding.disabled']
    .map(type => [type,z.strictObject({ tenantId:identifier,bindingId:identifier,moduleId:identifier,alias:identifier })] as const),
  ...['third-mapping.create','third-mapping.update','third-mapping.disable']
    .map(type => [type,z.strictObject({ mappingId:identifier,tenantId:identifier,systemCode:identifier })] as const),
  ...['platform.bootstrap','administrator.grant','administrator.update','administrator.revoke','business-grant.issue','business-grant.update','business-grant.revoke',
    'identity.disable','identity.session.revoke','member.add','member.remove','member.update']
    .map(type => [type,z.strictObject({ aggregateId:identifier })] as const),
  ['secret-intent.prepare',z.strictObject({ intentId:identifier,ownerKind:z.enum(['THIRD_PARTY_MAPPING','DATASOURCE_SOURCE']),
    ownerId:identifier,slot:identifier,operation:z.enum(['PUT','ROTATE','DELETE']) })],
  ...['prepared','write_unknown','stored','delete_unknown','store_deleted','db_committed','cleanup_pending','blocked_auth','conflict','failed','complete',
    'write-start','write-failed','cleanup-start','cleanup-retry','cleanup-no-effect','delete-failed']
    .map(action => [`secret-intent.${action}`,secretIntentTransitionPayload] as const),
  ['ISOLATION_MIGRATION_REQUESTED',z.strictObject({ migrationId:identifier,tenantId:identifier })],
  ['ISOLATION_MIGRATION_BLOCKED_AUTH',z.strictObject({ migrationId:identifier,tenantId:identifier,resumeState:isolationState })],
  ...['WRITE_FROZEN','COPYING','VERIFYING','ALL_FROZEN','SWITCHED','VERIFYING_TARGET','UNFREEZING','COMPLETE',
    'ROLLBACK_COPYING','ROLLBACK_VERIFYING','ROLLBACK_RESTORING','ROLLED_BACK','UNKNOWN','FAILED']
    .map(state => [`ISOLATION_MIGRATION_${state}`,z.strictObject({ migrationId:identifier,tenantId:identifier,cursor:z.number().int().nonnegative() })] as const),
]);

/** Versioned envelope with strict, event-specific payload allowlists. */
export const tenantEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: identifier,
  aggregateId: identifier,
  aggregateVersion: version,
  type: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*(?:[.-][A-Za-z0-9_-]+)*$/).max(160),
  payload: safePayload,
  occurredAt: z.iso.datetime({ offset: true }),
}).superRefine((event,context) => {
  const schema = eventPayloadSchemas.get(event.type);
  if (!schema) {
    context.addIssue({ code:'custom',path:['type'],message:'UNSUPPORTED_EVENT_TYPE' });
    return;
  }
  const parsed = schema.safeParse(event.payload);
  if (!parsed.success) for (const issue of parsed.error.issues) {
    context.addIssue({ code:'custom',path:['payload',...issue.path],message:'INVALID_EVENT_PAYLOAD' });
  }
  if (parsed.success && !matchesAggregate(event.type,event.aggregateId,parsed.data)) {
    context.addIssue({ code:'custom',path:['aggregateId'],message:'EVENT_AGGREGATE_MISMATCH' });
  }
}).transform(event => {
  const schema = eventPayloadSchemas.get(event.type);
  return schema ? { ...event,payload:schema.parse(event.payload) as Readonly<Record<string,unknown>> } : event;
});

export type TenantEvent = z.infer<typeof tenantEventSchema>;

function isSafePayload(value: unknown, depth = 0, budget = { nodes: 0, characters: 0 }): value is Readonly<Record<string, unknown>> {
  if (!isPlainRecord(value)) return false;
  const visit = (item: unknown, level: number): boolean => {
    budget.nodes++;
    if (budget.nodes > 400_000 || level > 8) return false;
    if (item === null || typeof item === 'boolean') return true;
    if (typeof item === 'number') return Number.isFinite(item);
    if (typeof item === 'string') { budget.characters += item.length; return item.length <= 4_000 && budget.characters <= 64 * 1024 * 1024; }
    if (Array.isArray(item)) return item.length <= 50_000 && item.every(child => visit(child,level+1));
    if (!isPlainRecord(item)) return false;
    const entries = Object.entries(item);
    budget.characters += entries.reduce((sum,[key]) => sum + key.length,0);
    if (budget.characters > 64 * 1024 * 1024) return false;
    return entries.length <= 100 && entries.every(([key,child]) =>
      /^[A-Za-z][A-Za-z0-9._-]{0,100}$/.test(key)
      && !/(secret|password|token|credential|endpoint|dsn|authorization|cookie|private.?key)/i.test(key)
      && visit(child,level+1));
  };
  return Object.keys(value).length <= 100 && Object.entries(value).every(([key,item]) =>
    /^[A-Za-z][A-Za-z0-9._-]{0,100}$/.test(key)
    && !/(secret|password|token|credential|endpoint|dsn|authorization|cookie|private.?key)/i.test(key)
    && visit(item,depth+1));
}

function matchesAggregate(type: string,aggregateId: string,payload: unknown): boolean {
  if (!isPlainRecord(payload)) return false;
  const text = (key:string): string | null => typeof payload[key] === 'string' ? payload[key] as string : null;
  const sequence = Number.isSafeInteger(payload.sequence) && (payload.sequence as number) > 0 ? payload.sequence as number : null;
  const tenantId = text('tenantId');
  if (type === 'tenant.archived' && text('localState') !== 'ARCHIVED') return false;
  if (type === 'tenant.restored' && text('localState') !== 'INACTIVE') return false;
  if (type === 'tenant.activated' && text('localState') !== 'ACTIVE') return false;
  if (type === 'tenant.deactivated' && text('localState') !== 'INACTIVE') return false;
  if (type === 'tenant.purge.requested' && text('localState') !== 'PURGING') return false;
  if (['tenant.created','tenant.provisioning-plan.updated','tenant.provision.completed'].includes(type)) return aggregateId === tenantId;
  if (['tenant.purge.recovered','tenant.purge.step_completed','tenant.purge.unknown','tenant.purge.failed','tenant.purge.blocked_auth'].includes(type)) {
    return aggregateId === text('workflowId');
  }
  if (['tenant.activated','tenant.deactivated','tenant.archived','tenant.restored','tenant.purge.requested','tenant.purged'].includes(type)) {
    return aggregateId === `tenant:${tenantId}`;
  }
  if (type === 'tenant.closure-rebuilt') return aggregateId === 'tenant-registry';
  if (type === 'tenant.subtree-moved') return aggregateId === text('sourceId');
  if (type === 'tenant.provision.handed_off' || type === 'tenant.provision.blocked_auth') return aggregateId === text('workflowId');
  if (type.startsWith('ISOLATION_MIGRATION_')) return aggregateId === text('migrationId') && tenantId !== null;
  if (Object.hasOwn(payload,'aggregateId')) return aggregateId === text('aggregateId');
  if (type.startsWith('tenant.provisioning-resource.')) {
    const suffix = type.slice('tenant.provisioning-resource.'.length);
    const status = text('status');
    if (suffix === 'reconciled') {
      const outcome = text('outcome');
      const validResult = outcome === 'CONFIRMED' && status === 'RESOURCE_CONFIRMED'
        || outcome === 'FAILED_NO_EFFECT' && status === 'FAILED'
        || outcome === 'UNKNOWN' && status === 'CREATE_UNKNOWN';
      return validResult && sequence !== null
        && aggregateId === `provisioning-resource:${text('workflowId')}:${sequence}`;
    }
    const intentMatchesStep = status === 'PENDING' && ['CREATE','ADOPT'].includes(text('step') ?? '')
      || status === 'MIGRATING' && text('step') === 'MIGRATE'
      || status === 'VERIFYING' && text('step') === 'VERIFY';
    return sequence !== null && aggregateId === `provisioning-resource:${text('workflowId')}:${sequence}`
      && (suffix === 'intent' ? intentMatchesStep : status === suffix.toUpperCase());
  }
  if (type.startsWith('config.')) return aggregateId === text('scope');
  if (type.startsWith('registry.')) return type.split('.')[1] === text('category')?.toLowerCase()
    && aggregateId === `registry:${text('category')?.toLowerCase()}`;
  if (type.startsWith('module-route.binding.')) return aggregateId === `datasource-binding:${text('bindingId')}`;
  if (type.startsWith('third-mapping.')) return aggregateId === `third-mapping:${tenantId}:${text('systemCode')}`;
  if (type.startsWith('secret-intent.')) {
    const action = type.slice('secret-intent.'.length);
    const state = text('state');
    const matchesState = action === 'prepare' || action === 'cleanup-start'
      || action === 'cleanup-retry' && state === 'DELETE_UNKNOWN'
      || action === 'write-start' && state === 'WRITE_UNKNOWN'
      || action === 'write-failed' && state === 'FAILED'
      || action === 'cleanup-no-effect' && state === 'CLEANUP_PENDING'
      || action === 'delete-failed' && state === 'FAILED'
      || action === state?.toLowerCase();
    return matchesState && aggregateId === `secret-intent:${text('intentId')}`;
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
