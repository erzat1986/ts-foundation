import assert from 'node:assert/strict';
import test from 'node:test';
import { PgTenantRepository } from '../../packages/tenant-postgres/src/tenant-repository.js';
import { PgSecretBindingRepository } from '../../packages/tenant-postgres/src/secret-binding-repository.js';
import type { OpaqueSecretRef } from '@ts-foundation/tenant-core';
import type { TransactionQuery } from '../../packages/tenant-postgres/src/tenant-repository.js';

test('every tenant insert and versioned update acquires the global tree lock first', async () => {
  const statements: string[] = [];
  const query = (async (sql: string) => {
    statements.push(sql);
    return { rows: [], rowCount: 1 };
  }) as unknown as TransactionQuery;
  const repository = new PgTenantRepository(query);
  const tenant = { id: 'locked', parentId: null, name: 'Locked', localState: 'INACTIVE' as const,
    provisioningState: 'PENDING' as const, isolationMode: 'SHARED' as const, version: 1 };

  await repository.insert(tenant);
  assert.match(statements[0]!, /pg_advisory_xact_lock/);
  statements.length = 0;
  await repository.updateVersioned({ ...tenant, version: 2 }, 1);
  assert.match(statements[0]!, /pg_advisory_xact_lock/);
});

test('config SecretRef owner changes acquire the shared tree lock before scope and node locks', async () => {
  const statements: string[] = [];
  const query = (async (sql: string) => {
    statements.push(sql);
    return { rows: [{ id: 'TENANT:t', version: 1, state: 'ACTIVE' }], rowCount: 1 };
  }) as unknown as TransactionQuery;
  const repository = new PgSecretBindingRepository(query);

  await repository.getOwnerVersion({ kind: 'CONFIG_NODE', id: 'config-value', slot: 'value' });

  assert.match(statements[0]!, /pg_advisory_xact_lock_shared/);
  assert.match(statements[1]!, /config_scope[\s\S]*FOR UPDATE OF s/);
  assert.match(statements[2]!, /set_config\('foundation\.config_service_write','on',true\)/);
  assert.match(statements[3]!, /config_node[\s\S]*FOR UPDATE/);
});

test('secret binding repository rejects values beyond database schema bounds before querying', async () => {
  let queryCount = 0;
  const query = (async () => { queryCount++; return { rows: [], rowCount: 0 }; }) as unknown as TransactionQuery;
  const repository = new PgSecretBindingRepository(query);
  await assert.rejects(repository.set({ kind: 'THIRD_PARTY_MAPPING', id: 'x'.repeat(129), slot: 'secret' }, 'opaque' as OpaqueSecretRef, 1), /INVALID_INPUT/);
  await assert.rejects(repository.set({ kind: 'THIRD_PARTY_MAPPING', id: 'valid', slot: 'x'.repeat(129) }, 'opaque' as OpaqueSecretRef, 1), /INVALID_INPUT/);
  await assert.rejects(repository.set({ kind: 'THIRD_PARTY_MAPPING', id: 'valid', slot: 'secret' }, 'x'.repeat(2049) as OpaqueSecretRef, 1), /INVALID_INPUT/);
  assert.equal(queryCount, 0);
});
