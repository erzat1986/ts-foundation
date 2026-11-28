import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { createE2EHostController } from './host-controller.ts';
import { createE2EVitePlugin } from './vite-plugin.ts';

test('injected sign-in adapter sends a return URL and the host controller uses the default profile', async () => {
  let selectedProfile = 'not-called';
  const controllerType = createE2EHostController();
  const controller = new controllerType({
    async signIn(profile) {
      selectedProfile = profile;
      return { cookieValue: 'a'.repeat(43), currentTenantId: 'tenant-default' };
    },
  });
  const tags = createE2EVitePlugin('http://127.0.0.1:43123').transformIndexHtml.handler();
  const adapter = tags.find(tag => tag.attrs?.['data-tenant-e2e-host'] !== undefined);
  assert.ok(adapter?.children);
  const window = {};
  let responseCookie;
  const fetch = async (path, init) => {
    assert.equal(path, '/_e2e/sign-in');
    const body = JSON.parse(init.body);
    const result = await controller.signIn({}, { setHeader(name, value) { responseCookie = [name, value]; } }, body);
    assert.deepEqual(responseCookie, ['Set-Cookie', 'tenant_e2e_session=' + 'a'.repeat(43) + '; Path=/; HttpOnly; SameSite=Lax']);
    return { ok: true, status: 201, async json() { return result; } };
  };
  runInNewContext(adapter.children, { window, fetch });

  await window.tenantAdminHost.signIn('/tenants?cursor=next');
  assert.equal(selectedProfile, undefined);
});

test('Vite adapter accepts only loopback HTTP(S) targets with valid ports', () => {
  for (const target of ['ftp://127.0.0.1:43123', 'http://127.0.0.1:70000', 'http://192.168.1.4:43123']) {
    assert.throws(() => createE2EVitePlugin(target));
  }
});

test('E2E controller sends malformed requests through the typed error path', async () => {
  const controllerType = createE2EHostController();
  const controller = new controllerType({
    async selectTenant() { assert.fail('invalid tenant must be rejected before identity work'); },
    async selectSecretRef() { assert.fail('invalid purpose must be rejected before secret lookup'); },
  });
  await assert.rejects(controller.selectTenant({}, { tenantId: 42 }), /INVALID_INPUT/);
  await assert.rejects(controller.selectSecretRef({}, { purpose: 'UNKNOWN' }), /INVALID_INPUT/);
});
