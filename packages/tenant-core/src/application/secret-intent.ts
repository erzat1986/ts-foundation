import { TenantError } from '../model/error.js';
import type { TenantContext } from '../model/identity.js';
import type { SecretIntent, SecretOperation, SecretOwner } from '../model/secret-intent.js';
import { transitionSecretIntent } from '../policies/secret-intent.js';
import type { Clock, SecretIntentUnitOfWork, SecretStoreResolver } from '../ports/index.js';

export interface PrepareSecretIntentCommand { readonly owner:SecretOwner; readonly operation:SecretOperation; readonly providerId:string; }
export interface SecretIntentRunResult { readonly intentId:string; readonly state:SecretIntent['state']; readonly outcome:'STORED'|'DB_COMMITTED'|'CLEANUP_PENDING'|'COMPLETE'|'UNKNOWN'|'FAILED'|'BLOCKED_AUTH'|'CONFLICT'; }
/** 只持久化经授权的PREPARED intent；不接收或返回秘密值，也不调用外部Store。 */
export class SecretIntentService {
  constructor(private readonly uow:SecretIntentUnitOfWork,private readonly nextId:()=>string,private readonly clock:Clock,private readonly stores?:SecretStoreResolver){}
  async prepare(actor:TenantContext,command:PrepareSecretIntentCommand):Promise<Pick<SecretIntent,'id'|'owner'|'operation'|'state'|'version'|'createdAt'>>{
    actor=snapshotActor(actor); const input=snapshotPrepareCommand(command);
    return this.uow.transaction(async tx=>{
      await tx.identities.verifyIdentity(actor);
      await tx.management.checkPlatform(actor,'secret:manage');
      const ownerVersion=await tx.bindings.getOwnerVersion(input.owner);
      const current=await tx.bindings.get(input.owner);
      const pending=await tx.intents.findPending(input.owner); if(pending)throw new TenantError('VERSION_CONFLICT');
      if(input.operation==='PUT'&&current)throw new TenantError('INVALID_TREE');
      if((input.operation==='ROTATE'||input.operation==='DELETE')&&!current)throw new TenantError('NOT_FOUND');
      const id=requiredId(this.nextId()); const now=this.clock.now();
      if(!isCanonicalTimestamp(now))throw new TenantError('INVALID_INPUT');
      const intent:SecretIntent={id,owner:{...input.owner},operation:input.operation,expectedOwnerVersion:ownerVersion,
        actor:{subjectId:actor.subjectId,sessionRef:actor.sessionRef},providerId:input.providerId,writeKey:`${id}:write`,deleteKey:`${id}:delete`,
        oldSecretRef:current?.secretRef??null,newSecretRef:null,writeReceiptRef:null,deleteReceiptRef:null,cleanupTarget:null,state:'PREPARED',resumeState:null,version:1,createdAt:now,updatedAt:now};
      await tx.intents.create(intent);
      const aggregateId=`secret-intent:${id}`;
      const eventId=requiredId(this.nextId());
      await tx.appendAudit({eventId,aggregateId,aggregateVersion:1,actorId:actor.subjectId,action:'secret-intent.prepare',requestId:id,occurredAt:now});
      await tx.appendOutbox({eventId,aggregateId,aggregateVersion:1,type:'secret-intent.prepare',payload:{intentId:id,ownerKind:input.owner.kind,ownerId:input.owner.id,slot:input.owner.slot,operation:input.operation},occurredAt:now});
      return{id:intent.id,owner:intent.owner,operation:intent.operation,state:intent.state,version:intent.version,createdAt:intent.createdAt};
    });
  }

  /** 每个外部写step先持久化WRITE_UNKNOWN，再在无数据库事务时调用Store一次。 */
  async executeWrite(actor:TenantContext,intentId:string,value:string):Promise<SecretIntentRunResult>{
    actor=snapshotActor(actor);requiredId(intentId);if(typeof value!=='string'||value.length===0)throw new TenantError('INVALID_INPUT');
    const intent=await this.authorizedStep(actor,intentId);
    if(intent.state==='BLOCKED_AUTH')return result(intent);
    if(intent.state==='STORED')return this.commitStored(actor,intent.id);
    if(intent.operation==='DELETE'||intent.state!=='PREPARED')return result(intent);
    const store=this.store(intent.providerId);
    const claimed=transitionSecretIntent(intent,'WRITE_UNKNOWN',this.clock.now());
    await this.persistTransition(actor,intent,claimed,'secret-intent.write-start');
    let receipt;
    try{
      receipt=await store.put({operationKey:intent.writeKey,owner:intent.owner,value});
    }catch{return{intentId:intent.id,state:'WRITE_UNKNOWN',outcome:'UNKNOWN'};}
    const stored=await this.recordWriteReceipt(actor,intent.id,receipt.secretRef,receipt.receiptRef);
    return this.commitStored(actor,stored.id);
  }

  /** WRITE_UNKNOWN只能lookup；UNKNOWN/NOT_FOUND绝不重新调用put。 */
  async reconcileWrite(actor:TenantContext,intentId:string):Promise<SecretIntentRunResult>{
    actor=snapshotActor(actor);requiredId(intentId);
    const intent=await this.authorizedStep(actor,intentId);
    if(intent.operation==='DELETE'||intent.state==='BLOCKED_AUTH')return result(intent);
    if(intent.state==='STORED')return this.commitStored(actor,intent.id);
    if(intent.state!=='WRITE_UNKNOWN')return result(intent);
    let receipt;
    try{receipt=await this.store(intent.providerId).lookup({operationKey:intent.writeKey,operation:'WRITE'});}
    catch{return{intentId:intent.id,state:intent.state,outcome:'UNKNOWN'};}
    if(receipt.operation!=='WRITE')return{intentId:intent.id,state:intent.state,outcome:'UNKNOWN'};
    if(receipt.status==='UNKNOWN'||receipt.status==='NOT_FOUND')return{intentId:intent.id,state:intent.state,outcome:'UNKNOWN'};
    if(receipt.status==='FAILED_NO_EFFECT'){
      const failed=transitionSecretIntent(intent,'FAILED',this.clock.now());
      await this.persistTransition(actor,intent,failed,'secret-intent.write-failed');
      return result(failed);
    }
    if(receipt.status!=='CONFIRMED')return{intentId:intent.id,state:intent.state,outcome:'UNKNOWN'};
    return this.commitStored(actor,(await this.recordWriteReceipt(actor,intent.id,receipt.secretRef,receipt.receiptRef)).id);
  }

  /** DELETE只调用一次；响应未知后只允许lookup，DB引用在确认前保持不变。 */
  async executeDelete(actor:TenantContext,intentId:string):Promise<SecretIntentRunResult>{
    actor=snapshotActor(actor);requiredId(intentId);
    const intent=await this.authorizedStep(actor,intentId);
    if(intent.state==='BLOCKED_AUTH')return result(intent);
    if(intent.operation!=='DELETE')throw new TenantError('INVALID_INPUT');
    if(intent.state==='STORE_DELETED')return this.commitDeleted(actor,intent.id);
    if(intent.state==='DELETE_UNKNOWN')return this.reconcileDelete(actor,intent.id);
    if(intent.state!=='PREPARED')return result(intent);
    const claimed=await this.claimDelete(actor,intent);
    if(claimed.state!=='DELETE_UNKNOWN'||!claimed.oldSecretRef)return result(claimed);
    try{
      const receipt=await this.store(claimed.providerId).delete({operationKey:claimed.deleteKey,secretRef:claimed.oldSecretRef});
      return this.commitDeleted(actor,(await this.recordDeleteReceipt(actor,claimed.id,receipt.receiptRef)).id);
    }catch{return{intentId:claimed.id,state:'DELETE_UNKNOWN',outcome:'UNKNOWN'};}
  }

  /** ROTATE旧ref或未绑定孤儿ref的清理；resume只lookup，不重放delete。 */
  async executeCleanup(actor:TenantContext,intentId:string):Promise<SecretIntentRunResult>{
    actor=snapshotActor(actor);requiredId(intentId);
    const current=await this.authorizedStep(actor,intentId);
    let intent=current;
    if(intent.state==='BLOCKED_AUTH')return result(intent);
    if(intent.operation==='DELETE')throw new TenantError('INVALID_INPUT');
    if(intent.cleanupTarget&&intent.state==='DELETE_UNKNOWN')return this.reconcileDelete(actor,intent.id);
    const retryCleanup=intent.state==='CLEANUP_PENDING'&&intent.cleanupNoEffect===true&&intent.cleanupTarget!==null;
    if(intent.state==='CLEANUP_PENDING'&&intent.cleanupNoEffect===true&&intent.cleanupTarget!==null){
      const deleteKey=this.nextId();
      if(deleteKey===intent.deleteKey)throw new TenantError('INVALID_INPUT');
      intent=transitionSecretIntent({...intent,deleteKey},'DELETE_UNKNOWN',this.clock.now(),'CONFIRMED_NO_EFFECT');
    }else if(intent.state==='DB_COMMITTED'&&intent.operation==='ROTATE'&&intent.oldSecretRef){
      const oldSecretRef=intent.oldSecretRef;
      intent=transitionSecretIntent({...intent,oldSecretRef,cleanupTarget:'OLD_REF'},'DELETE_UNKNOWN',this.clock.now());
    }else if(intent.state==='CLEANUP_PENDING'&&intent.cleanupTarget){
      intent=transitionSecretIntent(intent,'DELETE_UNKNOWN',this.clock.now());
    }else return result(intent);
    await this.persistTransition(actor,current,intent,retryCleanup?'secret-intent.cleanup-retry':'secret-intent.cleanup-start');
    const secretRef=intent.cleanupTarget==='NEW_REF'?intent.newSecretRef:intent.oldSecretRef;
    if(!secretRef)throw new TenantError('INVALID_TREE');
    try{
      const receipt=await this.store(intent.providerId).delete({operationKey:intent.deleteKey,secretRef});
      return this.completeCleanup(actor,intent,receipt.receiptRef);
    }catch{return{intentId:intent.id,state:'DELETE_UNKNOWN',outcome:'UNKNOWN'};}
  }

  /** DELETE或cleanup的未知结果均只查回执；绝不二次调用delete。 */
  async reconcileDelete(actor:TenantContext,intentId:string):Promise<SecretIntentRunResult>{
    actor=snapshotActor(actor);requiredId(intentId);
    const intent=await this.authorizedStep(actor,intentId);
    if(intent.state==='BLOCKED_AUTH')return result(intent);
    if(intent.operation==='DELETE'&&intent.state==='STORE_DELETED')return this.commitDeleted(actor,intent.id);
    if(intent.state!=='DELETE_UNKNOWN'&&!(intent.state==='CLEANUP_PENDING'&&intent.cleanupNoEffect))return result(intent);
    const cleanup=intent.operation!=='DELETE'&&intent.cleanupTarget!==null;
    if(intent.operation!=='DELETE'&&!cleanup)return result(intent);
    let receipt;
    try{receipt=await this.store(intent.providerId).lookup({operationKey:intent.deleteKey,operation:'DELETE'});}
    catch{return{intentId:intent.id,state:intent.state,outcome:'UNKNOWN'};}
    if(receipt.operation!=='DELETE')return{intentId:intent.id,state:intent.state,outcome:'UNKNOWN'};
    if(receipt.status==='UNKNOWN'||receipt.status==='NOT_FOUND')return{intentId:intent.id,state:intent.state,outcome:'UNKNOWN'};
    if(receipt.status==='FAILED_NO_EFFECT'){
      if(cleanup&&intent.cleanupTarget!==null){
        if(intent.cleanupNoEffect)return result(intent);
        const retry=transitionSecretIntent(intent,'CLEANUP_PENDING',this.clock.now(),'CONFIRMED_NO_EFFECT');
        await this.persistTransition(actor,intent,retry,'secret-intent.cleanup-no-effect');return result(retry);
      }
      const failed=transitionSecretIntent(intent,'FAILED',this.clock.now());
      await this.persistTransition(actor,intent,failed,'secret-intent.delete-failed');return result(failed);
    }
    if(receipt.status!=='CONFIRMED')return{intentId:intent.id,state:intent.state,outcome:'UNKNOWN'};
    if(cleanup)return this.completeCleanup(actor,intent,receipt.receiptRef);
    const deleted=await this.recordDeleteReceipt(actor,intent.id,receipt.receiptRef);
    return this.commitDeleted(actor,deleted.id);
  }

  /** Store已确认成功后仅重试本地引用事务，不再调用Store。 */
  async commitStored(actor:TenantContext,intentId:string):Promise<SecretIntentRunResult>{
    actor=snapshotActor(actor);requiredId(intentId);
    return this.uow.transaction(async tx=>{
      const current=await this.requireIntent(tx,intentId);
      const intent=await authorizeStepInTransaction(tx,actor,current,this.nextId,this.clock);
      if(intent.state==='BLOCKED_AUTH')return result(intent);
      if(intent.state!=='STORED'||!intent.newSecretRef)return result(intent);
      const newSecretRef=intent.newSecretRef;
      const ownerVersion=await tx.bindings.getOwnerVersion(intent.owner);
      if(ownerVersion!==intent.expectedOwnerVersion){
        const cleanup=transitionSecretIntent({...intent,newSecretRef,cleanupTarget:'NEW_REF'},'CLEANUP_PENDING',this.clock.now());
        await tx.intents.compareAndSet(cleanup,intent.version);await emitSafe(tx,this.nextId,intent,cleanup.state,actor.subjectId,this.clock);
        return result(cleanup);
      }
      const nextVersion=await tx.bindings.set(intent.owner,newSecretRef,ownerVersion);
      let committed=transitionSecretIntent(intent,'DB_COMMITTED',this.clock.now());
      await tx.intents.compareAndSet(committed,intent.version);
      await emitSafe(tx,this.nextId,intent,committed.state,actor.subjectId,this.clock,nextVersion);
      if(intent.operation==='PUT'){
        committed=transitionSecretIntent(committed,'COMPLETE',this.clock.now());
        await tx.intents.compareAndSet(committed,committed.version-1);
        await emitSafe(tx,this.nextId,intent,committed.state,actor.subjectId,this.clock,nextVersion,committed.version);
      }
      return result(committed);
    });
  }

  private async recordWriteReceipt(actor:TenantContext,intentId:string,secretRef:SecretIntent['newSecretRef'],receiptRef:SecretIntent['writeReceiptRef']):Promise<SecretIntent>{
    if(typeof secretRef!=='string'||!secretRef.trim()||receiptRef!==null&&(typeof receiptRef!=='string'||!receiptRef.trim()))throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx=>{
      const intent=await this.requireIntent(tx,intentId);await authorizeIntent(tx,actor,intent);
      if(intent.state!=='WRITE_UNKNOWN')return intent;
      const stored=transitionSecretIntent({...intent,newSecretRef:secretRef,writeReceiptRef:receiptRef},'STORED',this.clock.now());
      await tx.intents.compareAndSet(stored,intent.version);await emitSafe(tx,this.nextId,intent,stored.state,actor.subjectId,this.clock);
      return stored;
    });
  }
  private async claimDelete(actor:TenantContext,intent:SecretIntent):Promise<SecretIntent>{
    return this.uow.transaction(async tx=>{
      const current=await this.requireIntent(tx,intent.id);const authorized=await authorizeStepInTransaction(tx,actor,current,this.nextId,this.clock);
      if(authorized.state!=='PREPARED')return authorized;
      const ownerVersion=await tx.bindings.getOwnerVersionForCleanup(authorized.owner);
      const binding=await tx.bindings.get(authorized.owner);
      if(!binding||binding.secretRef!==authorized.oldSecretRef){
        const conflict=transitionSecretIntent(authorized,'CONFLICT',this.clock.now());
        await tx.intents.compareAndSet(conflict,authorized.version);await emitSafe(tx,this.nextId,authorized,conflict.state,actor.subjectId,this.clock,ownerVersion);
        return conflict;
      }
      const claimed=transitionSecretIntent(authorized,'DELETE_UNKNOWN',this.clock.now());
      await tx.intents.compareAndSet(claimed,authorized.version);await emitSafe(tx,this.nextId,authorized,claimed.state,actor.subjectId,this.clock,ownerVersion);
      return claimed;
    });
  }
  private async recordDeleteReceipt(actor:TenantContext,intentId:string,receiptRef:SecretIntent['deleteReceiptRef']):Promise<SecretIntent>{
    if(receiptRef!==null&&(typeof receiptRef!=='string'||!receiptRef.trim()))throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx=>{
      const intent=await this.requireIntent(tx,intentId);await authorizeIntent(tx,actor,intent);
      if(intent.state==='STORE_DELETED')return intent;
      if(intent.operation!=='DELETE'||intent.state!=='DELETE_UNKNOWN')return intent;
      const deleted=transitionSecretIntent({...intent,deleteReceiptRef:receiptRef},'STORE_DELETED',this.clock.now());
      await tx.intents.compareAndSet(deleted,intent.version);await emitSafe(tx,this.nextId,intent,deleted.state,actor.subjectId,this.clock);
      return deleted;
    });
  }
  private async commitDeleted(actor:TenantContext,intentId:string):Promise<SecretIntentRunResult>{
    return this.uow.transaction(async tx=>{
      const stored=await this.requireIntent(tx,intentId);const intent=await authorizeStepInTransaction(tx,actor,stored,this.nextId,this.clock);
      if(intent.state==='BLOCKED_AUTH')return result(intent);
      if(intent.operation!=='DELETE'||intent.state!=='STORE_DELETED'||!intent.oldSecretRef)return result(intent);
      const ownerVersion=await tx.bindings.getOwnerVersionForCleanup(intent.owner);
      const binding=await tx.bindings.get(intent.owner);
      if(binding&&binding.secretRef!==intent.oldSecretRef){
        const conflict=transitionSecretIntent(intent,'CONFLICT',this.clock.now());
        await tx.intents.compareAndSet(conflict,intent.version);await emitSafe(tx,this.nextId,intent,conflict.state,actor.subjectId,this.clock,ownerVersion);
        return result(conflict);
      }
      const nextOwnerVersion=binding?await tx.bindings.delete(intent.owner,ownerVersion):ownerVersion;
      const committed=transitionSecretIntent(intent,'DB_COMMITTED',this.clock.now());
      await tx.intents.compareAndSet(committed,intent.version);await emitSafe(tx,this.nextId,intent,committed.state,actor.subjectId,this.clock,nextOwnerVersion);
      const complete=transitionSecretIntent(committed,'COMPLETE',this.clock.now());
      await tx.intents.compareAndSet(complete,committed.version);await emitSafe(tx,this.nextId,intent,complete.state,actor.subjectId,this.clock,nextOwnerVersion,complete.version);
      return result(complete);
    });
  }
  private async completeCleanup(actor:TenantContext,confirmed:SecretIntent,receiptRef:SecretIntent['deleteReceiptRef']):Promise<SecretIntentRunResult>{
    if(receiptRef!==null&&(typeof receiptRef!=='string'||!receiptRef.trim()))throw new TenantError('INVALID_INPUT');
    return this.uow.transaction(async tx=>{
      const stored=await this.requireIntent(tx,confirmed.id);const intent=await authorizeStepInTransaction(tx,actor,stored,this.nextId,this.clock);
      if(intent.state==='BLOCKED_AUTH')return result(intent);
      if(intent.operation==='DELETE'||(intent.state!=='DELETE_UNKNOWN'&&!(intent.state==='CLEANUP_PENDING'&&intent.cleanupNoEffect))||!intent.cleanupTarget)return result(intent);
      if(intent.version!==confirmed.version || intent.deleteKey!==confirmed.deleteKey ||
          intent.cleanupTarget!==confirmed.cleanupTarget)throw new TenantError('VERSION_CONFLICT');
      const complete=transitionSecretIntent({...intent,deleteReceiptRef:receiptRef},'COMPLETE',this.clock.now(),'CONFIRMED_CLEANUP');
      await tx.intents.compareAndSet(complete,intent.version);await emitSafe(tx,this.nextId,intent,complete.state,actor.subjectId,this.clock);
      return result(complete);
    });
  }
  private async authorizedStep(actor:TenantContext,intentId:string):Promise<SecretIntent>{
    return this.uow.transaction(async tx=>{
      const intent=await this.requireIntent(tx,intentId);
      return authorizeStepInTransaction(tx,actor,intent,this.nextId,this.clock);
    });
  }
  private async requireIntent(tx:Parameters<Parameters<SecretIntentUnitOfWork['transaction']>[0]>[0],id:string):Promise<SecretIntent>{const intent=await tx.intents.get(id);if(!intent)throw new TenantError('NOT_FOUND');return intent;}
  private async persistTransition(actor:TenantContext,current:SecretIntent,next:SecretIntent,action:string):Promise<void>{
    await this.uow.transaction(async tx=>{const stored=await this.requireIntent(tx,current.id);await authorizeIntent(tx,actor,stored);if(stored.version!==current.version||stored.state!==current.state)throw new TenantError('VERSION_CONFLICT');await tx.intents.compareAndSet(next,current.version);await emitSafe(tx,this.nextId,current,next.state,actor.subjectId,this.clock,current.expectedOwnerVersion,next.version,action);});
  }
  private store(providerId:string){const store=this.stores?.get(providerId);if(!store)throw new TenantError('NOT_FOUND');return store;}
}

async function authorizeIntent(tx:Parameters<Parameters<SecretIntentUnitOfWork['transaction']>[0]>[0],actor:TenantContext,intent:SecretIntent):Promise<void>{
  if(actor.subjectId!==intent.actor.subjectId||actor.sessionRef!==intent.actor.sessionRef)throw new TenantError('FORBIDDEN');
  await tx.identities.verifyIdentity(actor);await tx.management.checkPlatform(actor,'secret:manage');
}
async function authorizeStepInTransaction(tx:Parameters<Parameters<SecretIntentUnitOfWork['transaction']>[0]>[0],actor:TenantContext,intent:SecretIntent,nextId:()=>string,clock:Clock):Promise<SecretIntent>{
  if(actor.subjectId!==intent.actor.subjectId||actor.sessionRef!==intent.actor.sessionRef)throw new TenantError('FORBIDDEN');
  try{await tx.identities.verifyIdentity(actor);await tx.management.checkPlatform(actor,'secret:manage');}
  catch(error){
    if(!(error instanceof TenantError)||!['FORBIDDEN','UNAUTHENTICATED'].includes(error.code))throw error;
    if(intent.state==='COMPLETE'||intent.state==='FAILED'||intent.state==='CONFLICT'||intent.state==='BLOCKED_AUTH')return intent;
    const blocked=transitionSecretIntent(intent,'BLOCKED_AUTH',clock.now());
    await tx.intents.compareAndSet(blocked,intent.version);await emitSafe(tx,nextId,intent,blocked.state,actor.subjectId,clock);return blocked;
  }
  if(intent.state==='BLOCKED_AUTH'){
    const resumed=transitionSecretIntent(intent,intent.resumeState!,clock.now());
    await tx.intents.compareAndSet(resumed,intent.version);await emitSafe(tx,nextId,intent,resumed.state,actor.subjectId,clock);return resumed;
  }
  return intent;
}
function result(intent:SecretIntent):SecretIntentRunResult{
  const outcome:SecretIntentRunResult['outcome']=intent.state==='CONFLICT'?'CONFLICT':intent.state==='COMPLETE'?'COMPLETE':intent.state==='FAILED'?'FAILED':intent.state==='BLOCKED_AUTH'?'BLOCKED_AUTH':intent.state==='STORED'?'STORED':intent.state==='DB_COMMITTED'?'DB_COMMITTED':intent.state==='CLEANUP_PENDING'?'CLEANUP_PENDING':'UNKNOWN';
  return{intentId:intent.id,state:intent.state,outcome};
}
async function emitSafe(tx:Parameters<Parameters<SecretIntentUnitOfWork['transaction']>[0]>[0],nextId:()=>string,intent:SecretIntent,state:SecretIntent['state'],actorId:string,clock:Clock,ownerVersion=intent.expectedOwnerVersion,aggregateVersion=intent.version+1,action=`secret-intent.${state.toLowerCase()}`):Promise<void>{
  const eventId=requiredId(nextId()),occurredAt=clock.now(),aggregateId=`secret-intent:${intent.id}`;
  if(!isCanonicalTimestamp(occurredAt))throw new TenantError('INVALID_INPUT');
  await tx.appendAudit({eventId,aggregateId,aggregateVersion,actorId,action,requestId:intent.id,occurredAt});
  await tx.appendOutbox({eventId,aggregateId,aggregateVersion,type:action,payload:{intentId:intent.id,ownerKind:intent.owner.kind,ownerId:intent.owner.id,slot:intent.owner.slot,state,ownerVersion},occurredAt});
}
function isCanonicalTimestamp(value:unknown):value is string{
  if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))return false;
  try{return new Date(value).toISOString()===value;}catch{return false;}
}
function validateActor(actor:TenantContext):void{if(!actor||typeof actor.subjectId!=='string'||!actor.subjectId.trim()||actor.subjectId.trim()!==actor.subjectId||typeof actor.sessionRef!=='string'||!actor.sessionRef.trim()||!Number.isSafeInteger(actor.identityVersion)||actor.identityVersion<1)throw new TenantError('INVALID_INPUT');}
function snapshotActor(value:unknown):TenantContext{
  try{
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();
    const fields=['subjectId','sessionRef','identityVersion','verifiedAt','selectedTenantId'] as const;
    const snapshot:Record<string,unknown>={};
    for(const field of fields){
      const descriptor=Object.getOwnPropertyDescriptor(value,field);
      if(!descriptor||!descriptor.enumerable||!('value' in descriptor))throw new Error();
      snapshot[field]=descriptor.value;
    }
    const actor=Object.freeze(snapshot) as unknown as TenantContext;
    validateActor(actor);
    return actor;
  }catch{throw new TenantError('INVALID_INPUT');}
}
function snapshotPrepareCommand(value:unknown):PrepareSecretIntentCommand{
  try{
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();
    const keys=Reflect.ownKeys(value);
    if(keys.length!==3||keys.some(key=>typeof key!=='string'||!['owner','operation','providerId'].includes(key)))throw new Error();
    const fields=new Map<string,unknown>();
    for(const key of ['owner','operation','providerId']){
      const descriptor=Object.getOwnPropertyDescriptor(value,key);
      if(!descriptor?.enumerable||!('value'in descriptor))throw new Error();
      fields.set(key,descriptor.value);
    }
    const ownerValue=fields.get('owner');
    if(!ownerValue||typeof ownerValue!=='object'||Array.isArray(ownerValue))throw new Error();
    const ownerKeys=Reflect.ownKeys(ownerValue);
    if(ownerKeys.length!==3||ownerKeys.some(key=>typeof key!=='string'||!['kind','id','slot'].includes(key)))throw new Error();
    const ownerFields=new Map<string,unknown>();
    for(const key of ['kind','id','slot']){
      const descriptor=Object.getOwnPropertyDescriptor(ownerValue,key);
      if(!descriptor?.enumerable||!('value'in descriptor))throw new Error();
      ownerFields.set(key,descriptor.value);
    }
    const kind=ownerFields.get('kind');
    const id=ownerFields.get('id');
    const slot=ownerFields.get('slot');
    const operation=fields.get('operation');
    const providerId=fields.get('providerId');
    if(!['THIRD_PARTY_MAPPING','DATASOURCE_SOURCE'].includes(String(kind))||!validId(id)||!validId(slot)||
        !['PUT','ROTATE','DELETE'].includes(String(operation))||!validId(providerId))throw new Error();
    return Object.freeze({owner:Object.freeze({kind:kind as SecretOwner['kind'],id,slot}),
      operation:operation as SecretOperation,providerId});
  }catch{throw new TenantError('INVALID_INPUT');}
}
function validId(value:unknown):value is string{return typeof value==='string'&&value.length<=128&&value.trim().length>0&&value.trim()===value;}
function requiredId(value:string):string{if(!validId(value))throw new TenantError('INVALID_INPUT');return value;}
