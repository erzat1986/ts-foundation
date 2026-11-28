import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgProvisioningResourceRepository } from '../../packages/tenant-postgres/src/provisioning-resource-repository.js';
import type { TransactionQuery } from '../../packages/tenant-postgres/src/tenant-repository.js';
import type { JsonValue } from '@ts-foundation/tenant-core';

test('resource repository rejects accessor-backed proof before issuing SQL', async () => {
  let getterReads = 0;
  const proof = Object.create(null) as Record<string,unknown>;
  Object.defineProperty(proof,'schemaVersion',{enumerable:true,get() {
    getterReads++;
    return getterReads === 1 ? 1 : 'password-should-not-be-persisted';
  }});
  let queryCalls = 0;
  const query = async (sql: string) => {
    queryCalls++;
    if (sql.includes('FROM foundation.workflow WHERE id=$1 FOR UPDATE')) {
      return { rows:[{state:'RUNNING',authorized_subject_id:'actor-1',owner:'worker-1',attempt:1,lease_valid:true}],rowCount:1 };
    }
    if (sql.includes('INSERT INTO foundation.provisioning_resource')) {
      return { rows:[],rowCount:1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const repository = new PgProvisioningResourceRepository(query as unknown as TransactionQuery);
  await assert.rejects(repository.create({
    workflowId:'workflow-1',tenantId:'tenant-1',planVersion:1,providerId:'postgres',targetRef:'profile-1',
    targetKind:'CREATE_NEW',step:'CREATE',attempt:1,sequence:1,operationKey:'operation-1',
    status:'PENDING',outcome:null,resourceRef:null,ownership:null,receiptRef:null,runtimeSecretRef:null,
    proof:proof as unknown as JsonValue,version:1,createdAt:'2026-11-23T00:00:00.000Z',updatedAt:'2026-11-23T00:00:00.000Z',
  },'actor-1',{id:'workflow-1',owner:'worker-1',attempt:1}), (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'INVALID_INPUT');
  assert.equal(getterReads,0);
  assert.equal(queryCalls,0);
});
