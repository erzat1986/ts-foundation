import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPgFixture } from './fixture.js';

const fixture = await createPgFixture();
after(() => fixture.close());

test('populated-table migration indexes are valid after standalone concurrent builds', async () => {
  const result = await fixture.pool.query<{ indexname: string; indisvalid: boolean; indisready: boolean }>(`
    SELECT i.relname AS indexname, x.indisvalid, x.indisready
    FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
    WHERE i.relname = ANY($1::text[])
  `, [['security_intent_membership_pending', 'tenant_closure_subtree_page', 'tenant_parent_tree']]);
  assert.deepEqual(new Set(result.rows.filter(row => row.indisvalid && row.indisready).map(row => row.indexname)),
    new Set(['security_intent_membership_pending', 'tenant_closure_subtree_page', 'tenant_parent_tree']));
});

test('large audit lookup backfill is outside the isolation-migration schema transaction', () => {
  const schema = readFileSync('packages/tenant-postgres/migrations/045-isolation-migration-target-intent.sql', 'utf8');
  const backfill = readFileSync('packages/tenant-postgres/migrations/045z-isolation-migration-request-id-backfill.sql', 'utf8');
  const constraint = readFileSync('packages/tenant-postgres/migrations/045zz-isolation-migration-request-id-constraint.sql', 'utf8');
  assert.equal(/UPDATE\s+foundation\.isolation_migration/i.test(schema), false);
  assert.match(schema, /ALTER COLUMN request_id SET DEFAULT gen_random_uuid\(\)::text/i);
  assert.match(backfill, /UPDATE\s+foundation\.isolation_migration[\s\S]*FROM\s+foundation\.audit/i);
  assert.ok(backfill.indexOf('WHERE request_id IS NULL') >= 0);
  assert.ok(constraint.indexOf('ALTER COLUMN request_id SET NOT NULL') >= 0);
});
