import { TenantError } from '@ts-foundation/tenant-core';
import type { SecretIntent, SecretIntentRepository, SecretOwner } from '@ts-foundation/tenant-core';
import type { QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';

interface IntentRow extends QueryResultRow {
  id:string; owner_kind:SecretOwner['kind']; owner_id:string; owner_slot:string; operation:SecretIntent['operation']; expected_owner_version:string|number;
  actor_subject_id:string; actor_session_ref:string; provider_id:string; write_key:string; delete_key:string;
  old_secret_ref:string|null; new_secret_ref:string|null; write_receipt_ref:string|null; delete_receipt_ref:string|null; cleanup_target:SecretIntent['cleanupTarget'];
  cleanup_no_effect:boolean; state:SecretIntent['state']; resume_state:SecretIntent['resumeState']; version:string|number; created_at:Date|string; updated_at:Date|string;
}
type CleanupFields =
  | { readonly cleanupTarget: null; readonly cleanupNoEffect?: never }
  | { readonly cleanupTarget: 'NEW_REF' | 'OLD_REF'; readonly cleanupNoEffect?: never }
  | { readonly cleanupTarget: 'NEW_REF' | 'OLD_REF'; readonly cleanupNoEffect: true };
const columns='id,owner_kind,owner_id,owner_slot,operation,expected_owner_version,actor_subject_id,actor_session_ref,provider_id,write_key,delete_key,old_secret_ref,new_secret_ref,write_receipt_ref,delete_receipt_ref,cleanup_target,state,resume_state,version,created_at,updated_at,cleanup_no_effect';

export class PgSecretIntentRepository implements SecretIntentRepository {
  constructor(private readonly query:TransactionQuery){}
  async get(id:string):Promise<SecretIntent|null>{
    const result=await this.query<IntentRow>(`SELECT ${columns} FROM foundation.secret_intent WHERE id=$1`,[valid(id)]);
    return result.rows[0]?mapIntent(result.rows[0]):null;
  }
  async findPending(owner:SecretOwner):Promise<SecretIntent|null>{
    const result=await this.query<IntentRow>(`SELECT ${columns} FROM foundation.secret_intent WHERE owner_kind=$1 AND owner_id=$2 AND owner_slot=$3 AND state NOT IN ('CONFLICT','FAILED','COMPLETE')`,ownerValues(owner));
    if((result.rowCount ?? result.rows.length)>1)throw new TenantError('INVALID_TREE');
    return result.rows[0]?mapIntent(result.rows[0]):null;
  }
  async create(intent:SecretIntent):Promise<void>{
    if(intent.version!==1)throw new TenantError('INVALID_INPUT');
    const values=intentValues(intent);
    try{await this.query(`INSERT INTO foundation.secret_intent(${columns}) VALUES(${Array.from({length:22},(_,i)=>`$${i+1}`).join(',')})`,values);}
    catch(error){if(pgCode(error)==='23505')throw new TenantError('INVALID_TREE');throw error;}
  }
  async compareAndSet(intent:SecretIntent,expectedVersion:number):Promise<void>{
    if(!Number.isSafeInteger(expectedVersion)||expectedVersion<1||intent.version!==expectedVersion+1)throw new TenantError('VERSION_CONFLICT');
    const values=intentValues(intent);
    const result=await this.query(`UPDATE foundation.secret_intent SET owner_kind=$2,owner_id=$3,owner_slot=$4,operation=$5,expected_owner_version=$6,actor_subject_id=$7,actor_session_ref=$8,provider_id=$9,write_key=$10,delete_key=$11,old_secret_ref=$12,new_secret_ref=$13,write_receipt_ref=$14,delete_receipt_ref=$15,cleanup_target=$16,state=$17,resume_state=$18,version=$19,created_at=$20,updated_at=$21,cleanup_no_effect=$22 WHERE id=$1 AND version=$23`,[...values,expectedVersion]);
    if(result.rowCount!==1)throw new TenantError('VERSION_CONFLICT');
  }
}
function ownerValues(owner:SecretOwner):unknown[]{if(!owner||!['THIRD_PARTY_MAPPING','DATASOURCE_SOURCE'].includes(owner.kind))throw new TenantError('INVALID_INPUT');return[owner.kind,valid(owner.id),valid(owner.slot)];}
function valid(value:unknown):string{if(typeof value!=='string'||value.length<1||value.trim()!==value)throw new TenantError('INVALID_INPUT');return value;}
function intentValues(i:SecretIntent):unknown[]{return[i.id,i.owner.kind,i.owner.id,i.owner.slot,i.operation,i.expectedOwnerVersion,i.actor.subjectId,i.actor.sessionRef,i.providerId,i.writeKey,i.deleteKey,i.oldSecretRef,i.newSecretRef,i.writeReceiptRef,i.deleteReceiptRef,i.cleanupTarget,i.state,i.resumeState,i.version,i.createdAt,i.updatedAt,i.cleanupNoEffect===true];}
function mapIntent(r:IntentRow):SecretIntent{
  const version=Number(r.version),ownerVersion=Number(r.expected_owner_version);
  if(!Number.isSafeInteger(version)||version<1||!Number.isSafeInteger(ownerVersion)||ownerVersion<1)throw new TenantError('INVALID_TREE');
  for (const ref of [r.old_secret_ref, r.new_secret_ref, r.write_receipt_ref, r.delete_receipt_ref]) {
    if (ref !== null && (typeof ref !== 'string' || ref.length === 0 || ref.length > 2048 || ref.trim() !== ref)) {
      throw new TenantError('INVALID_TREE');
    }
  }
  const state = r.state === 'BLOCKED_AUTH' ? r.resume_state : r.state;
  if (!state || !['PUT','ROTATE','DELETE'].includes(r.operation)) throw new TenantError('INVALID_TREE');
  if (r.operation !== 'DELETE' && ['STORED','DB_COMMITTED','COMPLETE'].includes(state)
      && r.new_secret_ref === null) throw new TenantError('INVALID_TREE');
  if (r.operation === 'DELETE' && ['STORE_DELETED','DB_COMMITTED','COMPLETE'].includes(state)
      && r.old_secret_ref === null) throw new TenantError('INVALID_TREE');
  if (r.operation === 'DELETE' && (state === 'WRITE_UNKNOWN' || state === 'STORED' || state === 'CLEANUP_PENDING') ||
      r.operation !== 'DELETE' && state === 'STORE_DELETED') throw new TenantError('INVALID_TREE');
  let cleanupFields: CleanupFields | null = null;
  if (r.cleanup_target === null) {
    if (!r.cleanup_no_effect) cleanupFields = { cleanupTarget: null };
  } else if (r.cleanup_target === 'NEW_REF' && r.new_secret_ref !== null) {
    cleanupFields = r.cleanup_no_effect
      ? { cleanupTarget: 'NEW_REF', cleanupNoEffect: true }
      : { cleanupTarget: 'NEW_REF' };
  } else if (r.cleanup_target === 'OLD_REF' && r.old_secret_ref !== null) {
    cleanupFields = r.cleanup_no_effect
      ? { cleanupTarget: 'OLD_REF', cleanupNoEffect: true }
      : { cleanupTarget: 'OLD_REF' };
  }
  if (!cleanupFields) throw new TenantError('INVALID_TREE');
  return { id:r.id,owner:{kind:r.owner_kind,id:r.owner_id,slot:r.owner_slot},operation:r.operation,expectedOwnerVersion:ownerVersion,
    actor:{subjectId:r.actor_subject_id,sessionRef:r.actor_session_ref},providerId:r.provider_id,writeKey:r.write_key,deleteKey:r.delete_key,
    oldSecretRef:r.old_secret_ref as SecretIntent['oldSecretRef'],newSecretRef:r.new_secret_ref as SecretIntent['newSecretRef'],
    writeReceiptRef:r.write_receipt_ref as SecretIntent['writeReceiptRef'],deleteReceiptRef:r.delete_receipt_ref as SecretIntent['deleteReceiptRef'],
    state:r.state,resumeState:r.resume_state,version,createdAt:intentTimestamp(r.created_at),updatedAt:intentTimestamp(r.updated_at),...cleanupFields
  } as unknown as SecretIntent;
}
function intentTimestamp(value: Date | string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TenantError('INVALID_TREE');
  return date.toISOString();
}
function pgCode(error:unknown):string|undefined{return typeof error==='object'&&error!==null&&'code'in error?String(error.code):undefined;}
