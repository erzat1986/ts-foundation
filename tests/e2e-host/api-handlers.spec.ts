import assert from 'node:assert/strict';
import test from 'node:test';
import { tenantApiOperations } from '@ts-foundation/tenant-contracts';
import { assertCompleteE2EHandlerMap } from './api-handlers.js';

test('the host requires a callable real handler for every canonical API operation', () => {
  const complete = Object.fromEntries(tenantApiOperations.map(operation => [operation.operationId, async () => ({ status: 200, body: {} })]));
  assert.ok(tenantApiOperations.some(operation => operation.method === 'GET'
    && operation.operationId === 'get_api_v1_tenants_tenantId_isolation_migrations'));
  assert.doesNotThrow(() => assertCompleteE2EHandlerMap(complete));
});

test('the host rejects missing, unexpected, or non-callable operation handlers', () => {
  const operationId = tenantApiOperations[0]!.operationId;
  const incomplete = Object.fromEntries(tenantApiOperations.slice(1).map(operation => [operation.operationId, async () => ({ status: 200, body: {} })]));
  assert.throws(() => assertCompleteE2EHandlerMap(incomplete), /E2E_HANDLER_MAP_INVALID missing=/);
  assert.throws(() => assertCompleteE2EHandlerMap({ ...incomplete, [operationId]: null }), /invalid=/);
  assert.throws(() => assertCompleteE2EHandlerMap({ ...incomplete, [operationId]: async () => ({}), rogue: async () => ({}) }), /unexpected=rogue/);
});
