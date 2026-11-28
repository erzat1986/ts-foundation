import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantError } from '../../packages/tenant-core/src/model/error.js';
import { ThirdMappingService } from '../../packages/tenant-core/src/application/third-mapping.js';
import type { TenantContext } from '../../packages/tenant-core/src/model/identity.js';
import type { ThirdPartyTenantMapping } from '../../packages/tenant-core/src/model/third-mapping.js';

const actor: TenantContext = { subjectId: 'admin', sessionRef: 'session', identityVersion: 1, verifiedAt: '2026-01-01T00:00:00Z', selectedTenantId: 'untrusted' };

function setup(readableTenant?: string, onAncestorLimit?: (value: number | undefined) => void, ancestorsOverride?: readonly { id: string; parentId: string | null }[]) {
  const rows: ThirdPartyTenantMapping[] = [];
  const audit: { action: string; aggregateVersion: number; actorId: string }[] = [];
  const outbox: { type: string; aggregateVersion: number }[] = [];
  const checks: string[] = [];
  let next = 0;
  const uow = { async transaction<T>(work: (tx: never) => Promise<T>) {
    const tx = {
      thirdMappings: {
        async getByTenantAndSystemCode(tenantId: string, systemCode: string) { return rows.find(r => r.tenantId === tenantId && r.systemCode === systemCode) ?? null; },
        async listByTenant(tenantId: string) { return rows.filter(r => r.tenantId === tenantId); },
        async listByTenantPage(tenantId: string, limit: number, afterSystemCode?: string) { return rows.filter(r => r.tenantId === tenantId && (afterSystemCode === undefined || r.systemCode > afterSystemCode)).sort((a,b) => a.systemCode < b.systemCode ? -1 : a.systemCode > b.systemCode ? 1 : 0).slice(0,limit); },
        async listByTenantIds(tenantIds: readonly string[], systemCode: string) { return rows.filter(r => tenantIds.includes(r.tenantId) && r.systemCode === systemCode); },
        async listEffectivePageCandidates(tenantIds: readonly string[], limit: number, afterSystemCode?: string) {
          const systemCodes = [...new Set(rows.filter(row => tenantIds.includes(row.tenantId) && row.state === 'ACTIVE'
            && (afterSystemCode === undefined || row.systemCode > afterSystemCode)).map(row => row.systemCode))]
            .sort((a, b) => a < b ? -1 : a > b ? 1 : 0).slice(0, limit);
          return { systemCodes, candidates: rows.filter(row => tenantIds.includes(row.tenantId) && systemCodes.includes(row.systemCode)) };
        },
        async insert(row: ThirdPartyTenantMapping) { if (rows.some(r => r.tenantId === row.tenantId && r.systemCode === row.systemCode)) throw new TenantError('INVALID_TREE'); rows.push(row); },
        async updateVersioned(row: ThirdPartyTenantMapping, expectedVersion: number) { const i = rows.findIndex(r => r.id === row.id); const current = rows[i]; if (!current || current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT'); rows[i] = row; },
        async disableVersioned(tenantId: string, systemCode: string, expectedVersion: number) { const i = rows.findIndex(r => r.tenantId === tenantId && r.systemCode === systemCode); const current = rows[i]; if (!current || current.version !== expectedVersion) throw new TenantError('VERSION_CONFLICT'); rows[i] = { ...current, state: 'INACTIVE', version: expectedVersion + 1 }; return rows[i]; },
      },
      tenants: {
        async get(id: string) { return [{ id: 'root', parentId: null }, { id: 'parent', parentId: 'root' }, { id: 'target', parentId: 'parent' }].find(t => t.id === id) ?? null; },
        async listAncestors(id: string, maxDepth?: number) { onAncestorLimit?.(maxDepth); if (ancestorsOverride) return ancestorsOverride; const ids = id === 'target' ? ['parent', 'root'] : id === 'parent' ? ['root'] : []; return ids.map(x => ({ id: x, parentId: x === 'parent' ? 'root' : null })); },
      },
      management: { async checkManagement(_actor: TenantContext, target: string, action: string) { checks.push(`${target}:${action}`); if (readableTenant && target !== readableTenant) throw new TenantError('FORBIDDEN'); } },
      async appendAudit(e: { action: string; aggregateVersion: number; actorId: string }) { audit.push(e); },
      async appendOutbox(e: { type: string; aggregateVersion: number }) { outbox.push(e); },
    };
    return work(tx as never);
  } };
  const service = new ThirdMappingService(uow, () => `id-${++next}`, { now: () => '2026-01-01T00:00:00.000Z' });
  return { service, rows, audit, outbox, checks };
}

test('registers safe metadata under the explicit tenant and emits aligned audit/outbox', async () => {
  const s = setup();
  const row = await s.service.register(actor, { tenantId: 'target', systemCode: 'erp', externalTenantId: 'external' });
  assert.equal(row.tenantId, 'target');
  assert.equal(row.version, 1);
  assert.equal(row.secretConfigured, false);
  assert.deepEqual(s.checks, ['target:third-mapping:manage']);
  assert.deepEqual(s.audit.map(e => [e.action, e.aggregateVersion, e.actorId]), [['third-mapping.create', 1, 'admin']]);
  assert.deepEqual(s.outbox.map(e => [e.type, e.aggregateVersion]), [['third-mapping.create', 1]]);
  assert.equal('secretRef' in row, false);
  assert.equal('secretValue' in row, false);
});

test('registration rejects missing external tenant identity before opening a transaction', async () => {
  let opened = 0;
  const service = new ThirdMappingService({ async transaction() { opened++; throw new Error('must not open'); } },
    () => 'unused', { now: () => '2026-01-01T00:00:00.000Z' });
  await assert.rejects(service.register(actor, { tenantId: 'target', systemCode: 'erp' } as never),
    (error: unknown) => error instanceof TenantError && error.code === 'INVALID_INPUT');
  assert.equal(opened, 0);
});

test('updates and disables with expected versions; stale writes do not emit events', async () => {
  const s = setup();
  const row = await s.service.register(actor, { tenantId: 'target', systemCode: 'erp', externalTenantId: 'external-erp',
    systemName: 'ERP', parameterName: 'tenant', externalTenantCode: 'old-code', externalTenantName: 'External ERP', description: 'keep this' });
  const changed = await s.service.update(actor, { tenantId: 'target', systemCode: 'erp', externalTenantCode: 'x', expectedVersion: row.version });
  assert.equal(changed.version, 2);
  assert.deepEqual([changed.externalTenantId, changed.systemName, changed.parameterName, changed.externalTenantName, changed.description],
    ['external-erp', 'ERP', 'tenant', 'External ERP', 'keep this']);
  await assert.rejects(s.service.update(actor, { tenantId: 'target', systemCode: 'erp', systemName: 'stale', expectedVersion: 1 }), /VERSION_CONFLICT/);
  const disabled = await s.service.disable(actor, { tenantId: 'target', systemCode: 'erp', expectedVersion: 2 });
  assert.equal(disabled.state, 'INACTIVE');
  assert.equal(disabled.version, 3);
  assert.equal(s.audit.length, 3);
  assert.equal(s.outbox.length, 3);
});

test('requires read authorization and resolves the nearest active ancestor from validated lineage', async () => {
  const s = setup();
  await s.service.register(actor, { tenantId: 'root', systemCode: 'erp', externalTenantId: 'root-ext' });
  await s.service.register(actor, { tenantId: 'parent', systemCode: 'erp', externalTenantId: 'parent-ext' });
  const effective = await s.service.resolveEffective(actor, 'target', 'erp');
  assert.equal(effective?.sourceTenantId, 'parent');
  assert.deepEqual(s.checks.slice(-1), ['target:third-mapping:read']);
});

test('target-scoped manager may read the effective inherited mapping for that target', async () => {
  const s = setup('target');
  s.rows.push({ id: 'parent-map', tenantId: 'parent', systemCode: 'erp', externalTenantId: 'parent-ext', secretConfigured: false, state: 'ACTIVE', version: 1 });
  const effective = await s.service.resolveEffective(actor, 'target', 'erp');
  assert.equal(effective?.mapping.externalTenantId, 'parent-ext');
  assert.equal(effective?.sourceTenantId, 'parent');
  assert.deepEqual(s.checks, ['target:third-mapping:read']);
});

test('effective mapping pages resolve nearest active values and bind the cursor to the target tenant', async () => {
  const s = setup();
  await s.service.register(actor, { tenantId: 'parent', systemCode: 'alpha', externalTenantId: 'parent-alpha' });
  await s.service.register(actor, { tenantId: 'target', systemCode: 'alpha', externalTenantId: 'target-alpha' });
  await s.service.register(actor, { tenantId: 'parent', systemCode: 'beta', externalTenantId: 'parent-beta' });
  await s.service.register(actor, { tenantId: 'parent', systemCode: 'gamma', externalTenantId: 'parent-gamma' });
  const targetGamma = await s.service.register(actor, { tenantId: 'target', systemCode: 'gamma', externalTenantId: 'target-gamma' });
  await s.service.disable(actor, { tenantId: 'target', systemCode: 'gamma', expectedVersion: targetGamma.version });

  const first = await s.service.listEffectivePage(actor, 'target', 2);
  assert.deepEqual(first.items.map(row => [row.mapping.systemCode, row.sourceTenantId]), [['alpha', 'target'], ['beta', 'parent']]);
  assert.ok(first.nextCursor);
  const second = await s.service.listEffectivePage(actor, 'target', 2, first.nextCursor!);
  assert.deepEqual(second.items.map(row => [row.mapping.systemCode, row.sourceTenantId]), [['gamma', 'parent']]);
  assert.equal(second.nextCursor, null);
  await assert.rejects(s.service.listEffectivePage(actor, 'root', 2, first.nextCursor!), /INVALID_INPUT/);
});

test('effective lookup requests a bounded ancestor snapshot', async () => {
  let requestedLimit: number | undefined;
  const s = setup(undefined, value => { requestedLimit = value; });
  await s.service.resolveEffective(actor, 'target', 'erp');
  assert.equal(requestedLimit, 64);
});

test('effective lookup stops on the bounded sentinel before validating an oversized lineage', async () => {
  const ancestors = Array.from({ length: 64 }, (_, index) => ({ id: `ancestor-${index}`, parentId: index === 63 ? null : `ancestor-${index + 1}` }));
  const s = setup(undefined, undefined, ancestors);
  await assert.rejects(s.service.resolveEffective(actor, 'target', 'erp'), /MAX_DEPTH/);
});

test('exact lookup never inherits and duplicate registration fails without partial events', async () => {
  const s = setup();
  await s.service.register(actor, { tenantId: 'root', systemCode: 'erp', externalTenantId: 'root-erp' });
  assert.equal(await s.service.getExact(actor, 'target', 'erp'), null);
  await assert.rejects(s.service.register(actor, { tenantId: 'root', systemCode: 'erp', externalTenantId: 'root-erp' }), /INVALID_TREE/);
  assert.equal(s.audit.length, 1);
  assert.equal(s.outbox.length, 1);
});

test('orders Unicode system codes by Unicode scalar value', async () => {
  const s = setup();
  const privateUse = '\uE000';
  const supplementary = '\u{10000}';
  await s.service.register(actor, { tenantId: 'target', systemCode: supplementary, externalTenantId: 'supplementary' });
  await s.service.register(actor, { tenantId: 'target', systemCode: privateUse, externalTenantId: 'private-use' });
  assert.deepEqual((await s.service.list(actor, 'target')).map(row => row.systemCode), [privateUse, supplementary]);
});

test('lists only the authorized explicit tenant in stable system code order', async () => {
  const s = setup();
  await s.service.register(actor, { tenantId: 'target', systemCode: 'z', externalTenantId: 'target-z' });
  await s.service.register(actor, { tenantId: 'target', systemCode: 'a', externalTenantId: 'target-a' });
  await s.service.register(actor, { tenantId: 'root', systemCode: 'b', externalTenantId: 'root-b' });
  assert.deepEqual((await s.service.list(actor, 'target')).map(row => row.systemCode), ['a', 'z']);
  assert.equal(s.checks.at(-1), 'target:third-mapping:read');
});

test('third-party mapping pages use stable tenant-bound keyset cursors and enforce limits', async () => {
  const s = setup();
  await s.service.register(actor, { tenantId: 'target', systemCode: 'gamma', externalTenantId: 'target-gamma' });
  await s.service.register(actor, { tenantId: 'target', systemCode: 'alpha', externalTenantId: 'target-alpha' });
  await s.service.register(actor, { tenantId: 'target', systemCode: 'beta', externalTenantId: 'target-beta' });

  const first = await s.service.listPage(actor, 'target', 2);
  assert.deepEqual(first.items.map(row => row.systemCode), ['alpha', 'beta']);
  assert.ok(first.nextCursor);
  const second = await s.service.listPage(actor, 'target', 2, first.nextCursor!);
  assert.deepEqual(second.items.map(row => row.systemCode), ['gamma']);
  assert.equal(second.nextCursor, null);
  await assert.rejects(s.service.listPage(actor, 'root', 2, first.nextCursor!), /INVALID_INPUT/);
  await assert.rejects(s.service.listPage(actor, 'target', 101), /INVALID_INPUT/);
  await assert.rejects(s.service.listPage(actor, 'target', 2, '%'), /INVALID_INPUT/);
});

test('rejects malformed actor and commands without trusting selectedTenantId', async () => {
  const s = setup();
  await assert.rejects(Reflect.apply(s.service.register, s.service, [{ ...actor, subjectId: '' }, { tenantId: 'target', systemCode: 'erp' }]), (e: unknown) => e instanceof TenantError && e.code === 'INVALID_INPUT');
  await assert.rejects(Reflect.apply(s.service.register, s.service, [actor, { tenantId: 'target', systemCode: 'erp', secret: 'forbidden' }]), (e: unknown) => e instanceof TenantError && e.code === 'INVALID_INPUT');
  assert.deepEqual(s.checks, []);
});

test('normalizes proxy traps during exact command inspection to INVALID_INPUT', async () => {
  const s = setup();
  const command = new Proxy({ tenantId: 'target', systemCode: 'erp' }, { getOwnPropertyDescriptor(target, property) {
    if (property === 'tenantId') throw new Error('hostile proxy trap'); return Reflect.getOwnPropertyDescriptor(target, property);
  } });
  await assert.rejects(Reflect.apply(s.service.register, s.service, [actor, command]), /INVALID_INPUT/);
});
