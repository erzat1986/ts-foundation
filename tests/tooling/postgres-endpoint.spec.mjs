import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePostgresEndpoint } from '../../scripts/postgres-endpoint.mjs';

test('PostgreSQL endpoint uses the published loopback port for Docker Desktop', () => {
  assert.deepEqual(resolvePostgresEndpoint('Docker Desktop', {}, '127.0.0.1:49152', 'tsf-tenant_test_default'), {
    host: '127.0.0.1', port: 49152,
  });
  assert.deepEqual(resolvePostgresEndpoint('Docker Desktop', {}, '0.0.0.0:49152', 'tsf-tenant_test_default'), {
    host: '127.0.0.1', port: 49152,
  });
  assert.deepEqual(resolvePostgresEndpoint('Docker Desktop', {}, '192.168.1.10:49152', 'tsf-tenant_test_default'), {
    host: '192.168.1.10', port: 49152,
  });
  assert.throws(() => resolvePostgresEndpoint('Docker Desktop', {}, '127.0.0.1:70000', 'tsf-tenant_test_default'), /PG_TEST_PUBLISHED_PORT_INVALID/);
  assert.throws(() => resolvePostgresEndpoint('Docker Desktop', {}, '', 'tsf-tenant_test_default'), /PG_TEST_PUBLISHED_PORT_INVALID/);
});

test('PostgreSQL endpoint uses the container bridge for a Linux Docker host', () => {
  assert.deepEqual(resolvePostgresEndpoint('Ubuntu Core 24', {
    'tsf-tenant_test_default': { IPAddress: '172.20.0.3' },
    shared: { IPAddress: '10.0.0.4' },
  }, '0.0.0.0:49152', 'tsf-tenant_test_default'), {
    host: '172.20.0.3', port: 5432,
  });
  assert.throws(() => resolvePostgresEndpoint('Ubuntu Core 24', {
    shared: { IPAddress: '10.0.0.4' },
  }, '0.0.0.0:49152', 'tsf-tenant_test_default'), /PG_TEST_BRIDGE_ADDRESS_INVALID/);
});
