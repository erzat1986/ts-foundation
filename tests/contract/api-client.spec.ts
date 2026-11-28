import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { TenantApiClient } from '../../packages/tenant-contracts/src/api-client.js';

test('TenantApiClient serializes validated request bodies as JSON for the transport', async () => {
  let sent: { readonly headers: Readonly<Record<string, string>>; readonly body?: unknown } | undefined;
  const client = new TenantApiClient({
    async send(request) {
      sent = request;
      return { status: 201, body: {
        id: 'tenant-a', version: 1, name: 'Tenant A', localState: 'INACTIVE',
        provisioningState: 'PENDING', effectiveActive: false,
      } };
    },
  });

  await client.request({
    operationId: 'post_api_v1_tenants',
    headers: { 'Idempotency-Key': 'tenant-create-a' },
    body: { name: 'Tenant A', isolationMode: 'SHARED' },
  } as never);

  assert.equal(sent?.headers['content-type'], 'application/json');
  assert.equal(typeof sent?.body, 'string');
  assert.deepEqual(JSON.parse(sent!.body as string), { name: 'Tenant A', isolationMode: 'SHARED' });
});

test('TenantApiClient sends a JSON body accepted by a fetch-style HTTP server', async () => {
  let received: unknown;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    assert.equal(request.headers['content-type'], 'application/json');
    received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    response.writeHead(201, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      id: 'tenant-a', version: 1, name: 'Tenant A', localState: 'INACTIVE',
      provisioningState: 'PENDING', effectiveActive: false,
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    const client = new TenantApiClient({
      async send(request) {
        const response = await fetch(`http://127.0.0.1:${address.port}${request.url}`, {
          method: request.method,
          headers: request.headers,
          ...(request.body === undefined ? {} : { body: request.body }),
        });
        return { status: response.status, body: await response.json() };
      },
    }, '');
    const result = await client.request({
      operationId: 'post_api_v1_tenants',
      headers: { 'Idempotency-Key': 'tenant-create-http' },
      body: { name: 'Tenant A', isolationMode: 'SHARED' },
    } as never);

    assert.deepEqual(received, { name: 'Tenant A', isolationMode: 'SHARED' });
    assert.equal((result as { readonly id: string }).id, 'tenant-a');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
