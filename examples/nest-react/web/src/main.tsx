import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TenantApiClient } from '@ts-foundation/tenant-contracts';
import { createSameOriginTenantTransport, TenantAdminApp } from '@ts-foundation/tenant-react';
import '@ts-foundation/tenant-react/styles.css';

declare global {
  interface Window {
    tenantAdminHost?: import('@ts-foundation/tenant-react').TenantAdminHost;
  }
}

const root = document.getElementById('root');
if (!root) throw new Error('TENANT_ADMIN_ROOT_MISSING');

if (!window.tenantAdminHost) {
  createRoot(root).render(<main className="tenant-screen"><section className="tenant-card">
    <p className="eyebrow">HOST INTEGRATION REQUIRED</p>
    <h1>需要宿主身份适配</h1>
    <p>请由宿主应用注入身份会话、登录、退出和租户切换适配。此示例不提供默认账号或凭据。</p>
  </section></main>);
} else {
  const client = new TenantApiClient(createSameOriginTenantTransport());
  createRoot(root).render(<StrictMode><TenantAdminApp client={client} host={window.tenantAdminHost} /></StrictMode>);
}
