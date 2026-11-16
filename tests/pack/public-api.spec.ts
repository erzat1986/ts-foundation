import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as postgres from '@ts-foundation/tenant-postgres';

test('internal business authorization query is not exposed outside the security barrier', () => {
  assert.equal('authorizeBusinessPermit' in postgres, false);
});
