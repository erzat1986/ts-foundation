import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { AdministratorService } from '../../packages/tenant-core/src/application/administrator.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { UnitOfWork } from '../../packages/tenant-core/src/ports/index.js';

const actor: TenantContext = {
  subjectId: 'platform-admin', sessionRef: 'session-a', identityVersion: 1,
  verifiedAt: '2026-01-01T00:00:00.000Z', selectedTenantId: 'tenant-a',
};

test('authorized administrator listing distinguishes a nonexistent tenant from an empty grant page', async () => {
  let queryCalls = 0;
  const uow = {
    async transaction<T>(work: (tx: never) => Promise<T>) {
      const tx = {
        identities: { async verifyIdentity() {} },
        management: { async checkManagement() {} },
        tenants: { async get(id: string) { return id === 'tenant-a' ? { id } : null; } },
        administratorQueries: { async listAdministratorsByTenantPage() { queryCalls++; return []; } },
      };
      return work(tx as never);
    },
  } as UnitOfWork;
  const service = new AdministratorService(uow, () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' });

  await assert.rejects(service.listTenantAdministrators(actor, 'tenant-missing'),
    (error: unknown) => error instanceof TenantError && error.code === 'NOT_FOUND');
  assert.equal(queryCalls, 0);
});
