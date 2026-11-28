import 'reflect-metadata';
import { Pool } from 'pg';
import { TenantError } from '@ts-foundation/tenant-core';
import { createExampleApplication } from './application.js';
import { createAndListenExampleApplication } from './startup.js';

const connectionString = process.env['DATABASE_URL'];
if (!connectionString) throw new Error('DATABASE_URL_REQUIRED');
const tenantId = process.env['EXAMPLE_TENANT_ID'];
const credential = process.env['EXAMPLE_BEARER_TOKEN'];
const businessConnectionString = process.env['TENANT_DATA_DATABASE_URL'];
const dataSourceId = process.env['EXAMPLE_DATA_SOURCE_ID'];
if (!tenantId || !credential) throw new Error('EXAMPLE_IDENTITY_ENV_REQUIRED');
if (!businessConnectionString || !dataSourceId) throw new Error('EXAMPLE_DATA_SOURCE_ENV_REQUIRED');

const pool = new Pool({ connectionString, max: 10 });
const port = Number(process.env['PORT'] ?? '3000');
const { application, url } = await createAndListenExampleApplication(pool, () => createExampleApplication(pool, {
  createBusinessPool(route) {
    if (route.sourceId !== dataSourceId) throw new Error('EXAMPLE_DATA_SOURCE_NOT_ALLOWED');
    return new Pool({ connectionString: businessConnectionString, max: 8 });
  },
  grantExpansionApproval: { async assertGrantExpansionPreapproved(_actor, request) {
    if (request.added.length > 0) throw new TenantError('FORBIDDEN');
  } },
}), port);
process.stdout.write(`Nest + PostgreSQL tenant sample listening at ${url}; use x-tenant-id=${tenantId} and the configured bearer token.\n`);

const shutdown = async () => {
  await application.close();
  await pool.end();
};
process.once('SIGINT', () => void shutdown().finally(() => process.exit(0)));
process.once('SIGTERM', () => void shutdown().finally(() => process.exit(0)));
