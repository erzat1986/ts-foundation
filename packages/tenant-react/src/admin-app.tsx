import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes, useLocation, useNavigate, useParams } from 'react-router';
import { invokeApi, safeRows } from './api.js';
import { runTenantSwitch } from './tenant-switch-guard.js';
import { AuditPage, JobPage, RecordPage, TenantDetailPage, TenantTreePage } from './pages.js';
import { tenantRouteMatchesScope } from './route-scope.js';
import { TenantScopeContext, useTenantAdminScope } from './scope.js';
import type { TenantAdminAppProps, TenantAdminHost, TenantAdminSession } from './scope.js';
export { useTenantAdminScope } from './scope.js';
export type { TenantAdminAppProps, TenantAdminHost, TenantAdminSession } from './scope.js';

/** Standalone React entry point. Existing routers can mount TenantAdminRoutes instead. */
export function TenantAdminApp({ client, host, basename }: TenantAdminAppProps) {
  return <BrowserRouter {...(basename === undefined ? {} : { basename })}>
    <TenantAdminRoutes client={client} host={host} />
  </BrowserRouter>;
}

export function TenantAdminRoutes({ client, host }: TenantAdminAppProps) {
  const [session, setSession] = useState<TenantAdminSession | null>(null);
  const [sessionState, setSessionState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [sessionError, setSessionError] = useState('');
  const [tenants, setTenants] = useState<readonly Record<string, unknown>[]>([]);
  const [scopeGeneration, setScopeGeneration] = useState(0);
  const generationRef = useRef(0);
  const directoryGenerationRef = useRef(0);
  const dirtyEditors = useRef(new Set<string>());
  const switchingTenant = useRef<{ current: { readonly tenantId: string; readonly promise: Promise<boolean> } | null }>({ current: null });
  const location = useLocation();
  const navigate = useNavigate();

  const refreshSession = useCallback(async () => {
    const generation = ++generationRef.current;
    setSessionState('loading');
    setSessionError('');
    try {
      const next = await host.getSession();
      if (generation !== generationRef.current) return;
      setSession(next);
      setSessionState('ready');
    } catch {
      if (generation !== generationRef.current) return;
      setSession(null);
      setSessionError('宿主身份服务暂不可用，请稍后重试。');
      setSessionState('error');
    }
  }, [host]);

  const searchTenants = useCallback(async (query: string) => {
    const request = ++directoryGenerationRef.current;
    const normalized = query.trim();
    const value = await invokeApi(client, 'GET', '/api/v1/tenants', {
      query: { limit: 50, ...(normalized ? { search: normalized } : {}) },
    });
    const results = safeRows(value);
    if (request === directoryGenerationRef.current) setTenants(results);
    return results;
  }, [client]);

  useEffect(() => { void refreshSession(); }, [refreshSession]);

  useEffect(() => {
    if (!session) {
      setTenants([]);
      return;
    }
    const generation = ++directoryGenerationRef.current;
    let active = true;
    void invokeApi(client, 'GET', '/api/v1/tenants', { query: { limit: 50 } }).then(value => {
      if (active && generation === directoryGenerationRef.current) setTenants(safeRows(value));
    }).catch(() => {
      if (active && generation === directoryGenerationRef.current) setTenants([]);
    });
    return () => { active = false; };
  }, [client, session?.currentTenantId, session, scopeGeneration]);

  const registerUnsavedEdit = useCallback((editorId: string, dirty: boolean) => {
    if (dirty) dirtyEditors.current.add(editorId);
    else dirtyEditors.current.delete(editorId);
  }, []);

  const switchTenant = useCallback((tenantId: string) => {
    if (!tenantId || tenantId === session?.currentTenantId) return Promise.resolve(true);
    return runTenantSwitch(switchingTenant.current, tenantId, async () => {
      // 先复用当前授权目录；未命中时按ID向服务端查证，避免分页缓存阻断新建租户的详情导航。
      let authorizedTenant = tenants.some(tenant => tenant.id === tenantId);
      if (!authorizedTenant) {
        const matches = await searchTenants(tenantId);
        authorizedTenant = matches.some(tenant => tenant.id === tenantId);
      }
      if (!authorizedTenant) throw new Error('TENANT_NOT_IN_DIRECTORY');
      if (dirtyEditors.current.size > 0 && !window.confirm('当前表单有未保存编辑。切换租户会丢弃这些内容，是否继续？')) return false;
      await host.selectTenant(tenantId);
      directoryGenerationRef.current += 1;
      setTenants([]);
      await refreshSession();
      setScopeGeneration(value => value + 1);
      const scopedPath = location.pathname.replace(/^\/tenants\/[^/]+/, `/tenants/${encodeURIComponent(tenantId)}`);
      if (scopedPath !== location.pathname) navigate(`${scopedPath}${location.search}${location.hash}`, { replace: true });
      return true;
    });
  }, [host, refreshSession, searchTenants, session?.currentTenantId, tenants, location.pathname, location.search, location.hash, navigate]);

  const value = useMemo(() => session ? ({ client, host, session, tenants, searchTenants, switchTenant, registerUnsavedEdit, refreshSession, scopeGeneration }) : null,
    [client, host, session, tenants, searchTenants, switchTenant, registerUnsavedEdit, refreshSession, scopeGeneration]);

  if (sessionState === 'loading') return <main className="tenant-ui tenant-screen" aria-live="polite">正在验证宿主会话…</main>;
  if (sessionState === 'error') return <main className="tenant-ui tenant-screen"><section className="tenant-card">
    <h1>身份服务暂不可用</h1><p role="alert">{sessionError}</p><button onClick={() => void refreshSession()}>重新连接</button>
  </section></main>;
  if (!session || !value) return <LoginScreen host={host} returnTo={`${location.pathname}${location.search}`} />;

  return <TenantScopeContext.Provider value={value}>
    <Routes>
      <Route element={<AdminLayout />}>
        <Route index element={<Navigate to="/tenants" replace />} />
        <Route path="login" element={<LoginScreen host={host} returnTo="/tenants" />} />
        <Route path="tenants" element={<RecordPage definition="tenants" />} />
        <Route path="tenants/:tenantId" element={<TenantDetailPage />} />
        <Route path="tenants/:tenantId/tree" element={<TenantTreePage />} />
        <Route path="tenants/:tenantId/members" element={<RecordPage definition="members" />} />
        <Route path="tenants/:tenantId/administrators" element={<RecordPage definition="administrators" />} />
        <Route path="tenants/:tenantId/access-grants" element={<RecordPage definition="access-grants" />} />
        <Route path="tenants/:tenantId/configs" element={<RecordPage definition="configs" />} />
        <Route path="tenants/:tenantId/effective-configs" element={<RecordPage definition="effective-configs" />} />
        <Route path="tenants/:tenantId/third-party-mappings" element={<RecordPage definition="third-party-mappings" />} />
        <Route path="tenants/:tenantId/effective-third-party-mappings" element={<RecordPage definition="effective-third-party-mappings" />} />
        <Route path="tenants/:tenantId/module-routes" element={<RecordPage definition="module-routes" />} />
        <Route path="tenants/:tenantId/isolation-migrations" element={<RecordPage definition="isolation-migrations" />} />
        <Route path="tenants/:tenantId/audit" element={<AuditPage />} />
        <Route path="tenants/:tenantId/lifecycle" element={<RecordPage definition="lifecycle" />} />
        <Route path="jobs/:jobId" element={<JobPage />} />
        <Route path="platform/modules" element={<RecordPage definition="platform-modules" />} />
        <Route path="platform/resources" element={<RecordPage definition="platform-resources" />} />
        <Route path="platform/datasources" element={<RecordPage definition="platform-datasources" />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  </TenantScopeContext.Provider>;
}

function LoginScreen({ host, returnTo }: { readonly host: TenantAdminHost; readonly returnTo: string }) {
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState('');
  const location = useLocation();
  const safeReturn = returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/tenants';
  return <main className="tenant-ui tenant-screen login-screen">
    <section className="tenant-card login-card">
      <p className="eyebrow">TENANT FOUNDATION</p>
      <h1>租户管理控制台</h1>
      <p>使用宿主应用配置的身份服务继续。此模块不收集或保存密码。</p>
      {message && <p role="alert">{message}</p>}
      <button disabled={working} onClick={() => {
        setWorking(true); setMessage('');
        void Promise.resolve(host.signIn(safeReturn)).then(() => window.location.assign(safeReturn))
          .catch(() => setMessage('无法连接宿主登录服务，请重试。')).finally(() => setWorking(false));
      }}>{working ? '正在连接…' : '通过宿主身份登录'}</button>
      <small>当前地址：{location.pathname}</small>
    </section>
  </main>;
}

function AdminLayout() {
  const { session, host, tenants, searchTenants, switchTenant, refreshSession } = useTenantAdminScope();
  const [switchError, setSwitchError] = useState('');
  const [scopeSearch, setScopeSearch] = useState('');
  const [scopeSearchBusy, setScopeSearchBusy] = useState(false);
  const tenantId = session.currentTenantId;
  const label = tenants.find(tenant => tenant.id === tenantId)?.name;
  return <div className="tenant-ui tenant-layout">
    <aside className="tenant-sidebar" aria-label="主导航">
      <header className="brand"><span className="brand-mark">TF</span><div><strong>Tenant Foundation</strong><small>管理控制台</small></div></header>
      <label className="scope-label" htmlFor="tenant-scope">当前管理租户</label>
      <form className="scope-search" onSubmit={event => {
        event.preventDefault(); setSwitchError(''); setScopeSearchBusy(true);
        void searchTenants(scopeSearch).catch(() => setSwitchError('无法搜索可管理租户，请重试。')).finally(() => setScopeSearchBusy(false));
      }}>
        <label htmlFor="tenant-scope-search">搜索可管理租户</label>
        <input id="tenant-scope-search" value={scopeSearch} maxLength={100} onChange={event => setScopeSearch(event.target.value)} />
        <button className="secondary-button" type="submit" disabled={scopeSearchBusy}>{scopeSearchBusy ? '搜索中…' : '查找租户'}</button>
      </form>
      <select id="tenant-scope" value={tenantId} onChange={event => {
        setSwitchError('');
        const nextTenantId = event.target.value;
        void switchTenant(nextTenantId).catch(() => setSwitchError('租户切换失败，请刷新后重试。'));
      }} aria-label="切换管理租户">
        <option value={tenantId}>{String(label ?? tenantId)}</option>
        {tenants.filter(tenant => tenant.id !== tenantId).map(tenant => <option key={String(tenant.id)} value={String(tenant.id)}>{String(tenant.name ?? tenant.id)}</option>)}
      </select>
      {Boolean(label) && <small className="scope-id">{String(label)} · {tenantId}</small>}
      {switchError && <p className="inline-error" role="alert">{switchError}</p>}
      <nav className="nav-groups">
        <NavGroup title="租户">
          <TenantLink to="/tenants">租户目录</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}`}>概览与生命周期</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/tree`}>租户树</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/members`}>成员</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/administrators`}>管理员</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/access-grants`}>业务授权</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/configs`}>本地配置</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/effective-configs`}>有效配置</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/third-party-mappings`}>第三方映射</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/effective-third-party-mappings`}>有效映射</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/module-routes`}>模块路由</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/isolation-migrations`}>隔离迁移</TenantLink>
          <TenantLink to={`/tenants/${encodeURIComponent(tenantId)}/audit`}>审计记录</TenantLink>
        </NavGroup>
        <NavGroup title="平台目录">
          <TenantLink to="/platform/modules">模块</TenantLink>
          <TenantLink to="/platform/resources">资源</TenantLink>
          <TenantLink to="/platform/datasources">数据源</TenantLink>
        </NavGroup>
      </nav>
      <footer className="sidebar-footer">
        <Link to="/jobs/lookup">作业查询</Link>
        <span>{session.displayName ?? '已验证用户'}</span>
        <button className="text-button" onClick={() => void Promise.resolve(host.signOut()).then(() => refreshSession()).catch(() => setSwitchError('退出登录失败。'))}>退出</button>
      </footer>
    </aside>
    <main className="tenant-main"><div className="mobile-scope">作用域：{tenantId}</div><OutletWithScope /></main>
  </div>;
}

function OutletWithScope() {
  const location = useLocation();
  const navigate = useNavigate();
  const { session, scopeGeneration } = useTenantAdminScope();
  const params = useParams();
  const routeTenantId = params.tenantId;
  const { switchTenant } = useTenantAdminScope();
  useEffect(() => {
    if (routeTenantId && routeTenantId !== session.currentTenantId) {
      void switchTenant(routeTenantId).then(switched => {
        if (switched) return;
        const currentTenantPath = `/tenants/${encodeURIComponent(session.currentTenantId)}`;
        const restoredPath = location.pathname.replace(/^\/tenants\/[^/]+/, currentTenantPath);
        navigate(`${restoredPath}${location.search}${location.hash}`, { replace: true });
      }).catch(() => undefined);
    }
  }, [routeTenantId, session.currentTenantId, switchTenant, navigate, location.pathname, location.search, location.hash]);
  if (!tenantRouteMatchesScope(routeTenantId, session.currentTenantId)) {
    return <p role="status" aria-live="polite">正在切换租户…</p>;
  }
  return <div key={`${session.currentTenantId}:${scopeGeneration}`} className="route-content"><Outlet /></div>;
}

function NavGroup({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return <section className="nav-group"><h2>{title}</h2>{children}</section>;
}

function TenantLink({ to, children }: { readonly to: string; readonly children: ReactNode }) {
  const location = useLocation();
  const active = location.pathname === to || to !== '/tenants' && location.pathname.startsWith(`${to}/`);
  return <Link className={active ? 'nav-link active' : 'nav-link'} aria-current={active ? 'page' : undefined} to={to}>{children}</Link>;
}

function NotFound() {
  return <section className="tenant-card"><h1>找不到此页面</h1><p>请检查地址，或从主导航选择页面。</p></section>;
}

\n