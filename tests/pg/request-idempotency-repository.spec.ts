import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '@ts-foundation/tenant-core';
import { PgRequestIdempotencyRepository } from '../../packages/tenant-postgres/src/request-idempotency-repository.js';

const query = async () => { throw new Error('query must not run for invalid input'); };
const hash = 'a'.repeat(64);
const key = { subjectId:'subject-a',scope:'tenant-a',operation:'update',key:'request-a' };

test('request idempotency rejects a null key with INVALID_INPUT', async () => {
  const repository = new PgRequestIdempotencyRepository(query as never);
  await assert.rejects(repository.claimIdempotency(null as never,hash),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});

test('request idempotency rejects non-string result references before SQL', async () => {
  const repository = new PgRequestIdempotencyRepository(query as never);
  await assert.rejects(repository.completeIdempotency(key,hash,'owner-a',123 as never),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
});
