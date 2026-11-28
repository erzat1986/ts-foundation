import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '@ts-foundation/tenant-core';
import type { Pool } from 'pg';
import { createExampleIdentity } from '../../examples/nest-postgres/src/identity.js';

const request = {
  method: 'GET',
  headers: { authorization: `Bearer ${'A'.repeat(43)}`, 'x-tenant-id': 'tenant-a' },
};

function identityPool(failOn: 'identity' | 'session' | 'authorization') {
  const infrastructureFailure = new Error('database connection lost');
  const pool = {
    async query(sql: string) {
      if (failOn === 'identity' && sql.includes('SELECT i.id AS "subjectId"')) throw infrastructureFailure;
      if (failOn === 'session' && sql.includes('FOR SHARE OF s,i')) throw infrastructureFailure;
      if (failOn === 'authorization' && sql.includes('FROM foundation.administrator a')) throw infrastructureFailure;
      if (sql.includes('SELECT i.id AS "subjectId"')) {
        return { rows: [{ subjectId: 'subject-a', sessionRef: 'session-a', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00.000Z' }], rowCount: 1 };
      }
      if (sql.includes('FOR SHARE OF s,i')) return { rows: [{}], rowCount: 1 };
      if (sql.includes('FROM foundation.administrator a')) return { rows: [{}], rowCount: 1 };
      throw new Error('UNEXPECTED_QUERY');
    },
  } as unknown as Pool;
  return { pool, infrastructureFailure };
}

for (const failurePoint of ['identity', 'session', 'authorization'] as const) {
  test(`example identity verifier preserves infrastructure failures from ${failurePoint} queries`, async () => {
    const { pool, infrastructureFailure } = identityPool(failurePoint);
    await assert.rejects(createExampleIdentity(pool).verify(request), error => error === infrastructureFailure);
  });
}

test('example identity verifier keeps explicit tenant authorization denials as FORBIDDEN', async () => {
  const deniedPool = {
    async query(sql: string) {
      if (sql.includes('SELECT i.id AS "subjectId"')) {
        return { rows: [{ subjectId: 'subject-a', sessionRef: 'session-a', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00.000Z' }], rowCount: 1 };
      }
      if (sql.includes('FOR SHARE OF s,i')) return { rows: [{}], rowCount: 1 };
      if (sql.includes('FROM foundation.administrator a')) return { rows: [], rowCount: 0 };
      throw new Error('UNEXPECTED_QUERY');
    },
  } as unknown as Pool;
  await assert.rejects(createExampleIdentity(deniedPool).verify(request), error => error instanceof TenantError && error.code === 'FORBIDDEN');
});
