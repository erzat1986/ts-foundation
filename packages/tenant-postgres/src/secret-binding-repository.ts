import { TenantError } from '@ts-foundation/tenant-core';
import type { OpaqueSecretRef, SecretBindingOwner, SecretBindingRepository } from '@ts-foundation/tenant-core';
import type { QueryResultRow } from 'pg';
import type { TransactionQuery } from './tenant-repository.js';
import { TREE_LOCK } from './tree-lock.js';

interface BindingRow extends QueryResultRow { secret_ref:string; owner_version:string|number; }
export class PgSecretBindingRepository implements SecretBindingRepository {
  constructor(private readonly query:TransactionQuery){}
  async getOwnerVersion(owner:SecretBindingOwner):Promise<number>{
    const [kind,id]=ownerArgs(owner);
    // PREPARED intent要在同一事务里占住owner行，防止version检查后、intent落库前owner被改版。
    if(kind==='CONFIG_NODE') await this.lockConfigOwnerScope(id);
    let result: {rows:Array<{version:string|number;state:string}>};
    if(kind==='THIRD_PARTY_MAPPING') result=await this.query<{version:string|number;state:string}>(
      'SELECT version,state FROM foundation.third_party_tenant_mapping WHERE id=$1 FOR UPDATE',[id]);
    else if(kind==='DATASOURCE_SOURCE') result=await this.query<{version:string|number;state:string}>(
      "SELECT version,state FROM foundation.registry_node WHERE category='DATASOURCE' AND node_type='SOURCE' AND id=$1 FOR UPDATE",[id]);
    else result=await this.query<{version:string|number;state:string}>(
      "SELECT version,state FROM foundation.config_node WHERE id=$1 AND node_type='VALUE' FOR UPDATE",[id]);
    const row=result.rows[0]; if(!row)throw new TenantError('NOT_FOUND'); if(row.state!=='ACTIVE')throw new TenantError('FORBIDDEN');
    return version(row.version);
  }
  async getOwnerVersionForCleanup(owner:SecretBindingOwner):Promise<number>{
    const [kind,id]=ownerArgs(owner);
    if(kind==='CONFIG_NODE') await this.lockConfigOwnerScope(id);
    let result: {rows:Array<{version:string|number}>};
    if(kind==='THIRD_PARTY_MAPPING') result=await this.query<{version:string|number}>(
      'SELECT version FROM foundation.third_party_tenant_mapping WHERE id=$1 FOR UPDATE',[id]);
    else if(kind==='DATASOURCE_SOURCE') result=await this.query<{version:string|number}>(
      "SELECT version FROM foundation.registry_node WHERE category='DATASOURCE' AND node_type='SOURCE' AND id=$1 FOR UPDATE",[id]);
    else result=await this.query<{version:string|number}>(
      "SELECT version FROM foundation.config_node WHERE id=$1 AND node_type='VALUE' FOR UPDATE",[id]);
    if(!result.rows[0])throw new TenantError('NOT_FOUND');
    return version(result.rows[0].version);
  }
  async get(owner:SecretBindingOwner):Promise<{readonly secretRef:OpaqueSecretRef;readonly ownerVersion:number}|null>{
    const result=await this.query<BindingRow>('SELECT secret_ref,owner_version FROM foundation.secret_binding WHERE owner_kind=$1 AND owner_id=$2 AND owner_slot=$3',ownerArgs(owner));
    const row=result.rows[0]; if(!row)return null;
    const version=Number(row.owner_version); if(!Number.isSafeInteger(version)||version<1)throw new TenantError('INVALID_TREE');
    return{secretRef:row.secret_ref as OpaqueSecretRef,ownerVersion:version};
  }
  async set(owner:SecretBindingOwner,secretRef:OpaqueSecretRef,expectedOwnerVersion:number):Promise<number>{
    validVersion(expectedOwnerVersion); valid(secretRef);
    if (secretRef.length > 2048) throw new TenantError('INVALID_INPUT');
    const [kind,id,slot]=ownerArgs(owner);
    if(kind==='CONFIG_NODE') await this.lockConfigOwnerScope(id);
    try {
      const updated=await this.query<BindingRow>(`UPDATE foundation.secret_binding SET secret_ref=$4 WHERE owner_kind=$1 AND owner_id=$2 AND owner_slot=$3 AND owner_version=$5 RETURNING owner_version`,[kind,id,slot,secretRef,expectedOwnerVersion]);
      if(updated.rowCount===1)return version(updated.rows[0]!.owner_version);
      const inserted=await this.query<BindingRow>(`INSERT INTO foundation.secret_binding(owner_kind,owner_id,owner_slot,secret_ref,owner_version) VALUES($1,$2,$3,$4,$5) RETURNING owner_version`,[kind,id,slot,secretRef,expectedOwnerVersion]);
      return version(inserted.rows[0]!.owner_version);
    } catch(error){if(pgCode(error)==='23514'||pgCode(error)==='23505')throw new TenantError('VERSION_CONFLICT');throw error;}
  }
  async delete(owner:SecretBindingOwner,expectedOwnerVersion:number):Promise<number>{
    validVersion(expectedOwnerVersion);
    const args=ownerArgs(owner);
    if(args[0]==='CONFIG_NODE') await this.lockConfigOwnerScope(args[1]);
    try {
      const result=await this.query<BindingRow>(`DELETE FROM foundation.secret_binding WHERE owner_kind=$1 AND owner_id=$2 AND owner_slot=$3 AND owner_version=$4 RETURNING owner_version`,[...args,expectedOwnerVersion]);
      if(result.rowCount!==1)throw new TenantError('VERSION_CONFLICT');
      return version(result.rows[0]!.owner_version)+1;
    } catch(error){if(pgCode(error)==='23514')throw new TenantError('VERSION_CONFLICT');throw error;}
  }

  private async lockConfigOwnerScope(id:string):Promise<void>{
    // SecretRef绑定会推进config_node.version/secret_configured；与配置写入采用相同的树共享锁→scope锁顺序，供树移动排他锁稳定重算预览。
    await this.query('SELECT pg_advisory_xact_lock_shared($1,$2)',[...TREE_LOCK]);
    const result=await this.query('SELECT s.id FROM foundation.config_node n JOIN foundation.config_scope s ON s.id=n.scope_id WHERE n.id=$1 AND n.node_type=\'VALUE\' FOR UPDATE OF s',[id]);
    if(result.rowCount!==1)throw new TenantError('NOT_FOUND');
    await this.query("SELECT set_config('foundation.config_service_write','on',true)");
  }
}
function ownerArgs(owner:SecretBindingOwner):[SecretBindingOwner['kind'],string,string]{
  if(!owner||!['THIRD_PARTY_MAPPING','DATASOURCE_SOURCE','CONFIG_NODE'].includes(owner.kind))throw new TenantError('INVALID_INPUT');
  const id=valid(owner.id); const slot=valid(owner.slot);
  if(owner.kind==='CONFIG_NODE'&&slot!=='value')throw new TenantError('INVALID_INPUT');
  return[owner.kind,id,slot];
}
function valid(value:unknown):string{if(typeof value!=='string'||!value.trim()||value.trim()!==value||value.length>128)throw new TenantError('INVALID_INPUT');return value;}
function validVersion(value:number):void{if(!Number.isSafeInteger(value)||value<1||value>2_147_483_647)throw new TenantError('INVALID_INPUT');}
function version(value:string|number):number{const n=Number(value);if(!Number.isSafeInteger(n)||n<1)throw new TenantError('INVALID_TREE');return n;}
function pgCode(error:unknown):string|undefined{return typeof error==='object'&&error!==null&&'code'in error?String(error.code):undefined;}
