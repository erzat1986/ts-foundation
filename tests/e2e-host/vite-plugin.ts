import type { Plugin } from 'vite';

export function createE2EVitePlugin(apiTarget: string): Plugin {
  const target = new URL(apiTarget);
  const port = target.port === '' ? (target.protocol === 'https:' ? 443 : target.protocol === 'http:' ? 80 : NaN) : Number(target.port);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('E2E_API_TARGET_PROTOCOL_INVALID');
  if (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost') throw new Error('E2E_API_TARGET_MUST_BE_LOOPBACK');
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || target.username || target.password
    || target.pathname !== '/' || target.search || target.hash) throw new Error('E2E_API_TARGET_INVALID');
  return {
    name: 'tenant-e2e-host-adapter',
    config() {
      const proxy = {
        '/api/v1': { target: target.origin, changeOrigin: false },
        '/_e2e': { target: target.origin, changeOrigin: false },
      };
      return { server: { host: '127.0.0.1', proxy }, preview: { host: '127.0.0.1', proxy } };
    },
    transformIndexHtml: {
      order: 'pre',
      handler() {
        return [{ tag: 'script', attrs: { 'data-tenant-e2e-host': '' }, children: HOST_ADAPTER, injectTo: 'head-prepend' }];
      },
    },
  };
}

const HOST_ADAPTER = `(() => {
  const request = async (path, init) => {
    const response = await fetch(path, { credentials: 'same-origin', ...init });
    if (!response.ok) throw new Error('E2E_HOST_REQUEST_FAILED');
    return response.status === 204 ? null : response.json();
  };
  window.tenantAdminHost = {
    async getSession() { return (await request('/_e2e/session')).session; },
    async signIn(returnTo) { await request('/_e2e/sign-in', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ returnTo }) }); },
    async signOut() { await request('/_e2e/sign-out', { method: 'POST' }); },
    async selectTenant(tenantId) { await request('/_e2e/select-tenant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tenantId }) }); },
    async selectSecretRef(purpose) { return (await request('/_e2e/select-secret-ref', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ purpose }) })).secretRef; }
  };
})();`;
