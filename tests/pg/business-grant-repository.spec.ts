import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PgBusinessGrantRepository } from '../../packages/tenant-postgres/src/business-grant-repository.js';
import type { TransactionQuery } from '../../packages/tenant-postgres/src/tenant-repository.js';

test('grant repository maps malformed persisted timestamps to a domain error', async () => {
  const query = (async () => ({ rows: [{
    id: 'grant-1', subject_id: 'subject-1', target_tenant_id: 'tenant-1', resource: 'reports', actions: ['read'],
    include_descendants: false, valid_from: '2026-01-01T00:00:00Z', expires_at: 'infinity', state: 'ACTIVE', version: 1,
  }], rowCount: 1 })) as unknown as TransactionQuery;
  const repository = new PgBusinessGrantRepository(query);
  await assert.rejects(repository.getAccessGrant('grant-1'), { code: 'INVALID_TREE' });
});
