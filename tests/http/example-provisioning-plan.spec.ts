import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '@ts-foundation/tenant-core';
import { createExampleTenantProvisioningPlanFactory } from '../../examples/nest-postgres/src/application.js';

test('example tenant provisioning stays disabled unless the host provides a plan factory', () => {
  assert.throws(() => createExampleTenantProvisioningPlanFactory()({ isolationMode:'SHARED' }),
    (error: unknown) => error instanceof TenantError && error.code === 'CONFLICT');
});

test('example tenant provisioning delegates plan selection to the configured host factory', () => {
  const plan = { targetKind:'CREATE_NEW' as const,providerId:'postgres',targetRef:'host-target',migrationPolicyId:'tenant-schema-v1',
    routes:[{moduleId:'example-orders',alias:'primary',expectedBindingVersion:null}] };
  let received: unknown;
  const factory = createExampleTenantProvisioningPlanFactory(input => { received=input; return plan; });
  assert.deepEqual(factory({ isolationMode:'DEDICATED',existingSourceId:'source-a' }),plan);
  assert.deepEqual(received,{isolationMode:'DEDICATED',existingSourceId:'source-a'});
});
