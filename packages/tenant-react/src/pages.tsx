import { useEffect, useLayoutEffect, useMemo, useRef, useState, useId, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams } from 'react-router';
import {
  TenantApiClientError,
  tenantApiOpenApi,
  tenantApiRequestBodySchema,
  type TenantApiOperation,
} from '@ts-foundation/tenant-contracts';
import { findOperation, invokeApi, newIdempotencyKey, safeDisplayValue, safeFields, safeRecord, safeRows } from './api.js';
import { useTenantAdminScope } from './scope.js';
import { isHiddenByCollapsedAncestor } from './tree-visibility.js';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type PageDefinition = {
  readonly title: string;
  readonly description: string;
  readonly path: string;
  readonly columns: readonly string[];
  readonly create?: boolean;
  readonly update?: boolean;
  readonly remove?: boolean;
  readonly secretPurpose?: 'CONFIG' | 'DATA_SOURCE' | 'THIRD_PARTY_MAPPING';
};

const definitions: Readonly<Record<string, PageDefinition>> = {
  tenants: { title: '租户目录', description: '查看当前宿主身份可管理的租户，并创建新的开通请求。', path: '/api/v1/tenants', columns: ['name','id','parentId','localState','effectiveActive','blockingAncestorId','provisioningState','isolationMode','version'], create: true },
  members: { title: '成员', description: '成员身份与状态由服务端确认；变更主体会经过许可排空。', path: '/api/v1/tenants/{tenantId}/members', columns: ['subjectId','state','version','id','updatedAt'], create: true, update: true, remove: true },
  administrators: { title: '管理员', description: '管理权限与业务授权分开管理。只显示当前管理范围内的记录。', path: '/api/v1/tenants/{tenantId}/administrators', columns: ['subjectId','managementActions','state','version','id'], create: true, update: true, remove: true },
  'access-grants': { title: '业务授权', description: '授权目标、资源、动作、后代范围和期限必须明确。', path: '/api/v1/tenants/{tenantId}/access-grants', columns: ['subjectId','targetTenantId','resource','actions','includeDescendants','expiresAt','state','version','id'], create: true, update: true, remove: true },
  configs: { title: '本地配置', description: 'SET写入值，CLEAR显式遮蔽继承，删除本层设置使用UNSET。', path: '/api/v1/tenants/{tenantId}/configs', columns: ['type','parentId','name','namespace','key','mode','value','secretConfigured','version','id'], create: true, update: true, remove: true, secretPurpose: 'CONFIG' },
  'effective-configs': { title: '有效配置', description: '只读展示最近有效来源与继承路径；秘密值不会返回。', path: '/api/v1/tenants/{tenantId}/effective-configs', columns: ['namespace','key','mode','sourceScope','sourceTenantId','inheritancePath','secretConfigured','configVersion'], },
  'third-party-mappings': { title: '第三方映射', description: '秘密引用仅通过宿主秘密库选择；列表只显示是否已配置。', path: '/api/v1/tenants/{tenantId}/third-party-mappings', columns: ['systemCode','systemName','externalTenantId','externalTenantCode','externalTenantName','description','secretConfigured','state','version','id'], create: true, update: true, remove: true, secretPurpose: 'THIRD_PARTY_MAPPING' },
  'effective-third-party-mappings': { title: '有效第三方映射', description: '按租户祖先优先级解析的只读映射。', path: '/api/v1/tenants/{tenantId}/effective-third-party-mappings', columns: ['systemCode','systemName','externalTenantId','externalTenantCode','externalTenantName','sourceTenantId','description'], },
  'module-routes': { title: '模块路由', description: '展示当前绑定版本实际发布到数据面的匹配规则；未发布的改动会明确标记。', path: '/api/v1/tenants/{tenantId}/module-routes', columns: ['moduleId','alias','sourceId','matchedRule','fallbackOrder','isDefault','poolOverride','state','version','id'], create: true, update: true, remove: true },
  'isolation-migrations': { title: '隔离迁移记录', description: '迁移以持久任务运行；模式切换和回滚以服务端作业状态为准。', path: '/api/v1/tenants/{tenantId}/isolation-migrations', columns: ['id','state','type','step','attempt','requestId','version'] },
  'platform-modules': { title: '平台模块', description: '模块目录支持分层管理，排序和版本由服务端维护。', path: '/api/v1/platform/modules', columns: ['code','name','serviceName','parentId','orderKey','state','version','id'], create: true, update: true, remove: true },
  'platform-resources': { title: '平台资源', description: '资源目录定义菜单与动作标识，不代表最终执行授权。', path: '/api/v1/platform/resources', columns: ['code','label','type','clientType','pagePath','parentId','orderKey','state','version','id'], create: true, update: true, remove: true },
  'platform-datasources': { title: '平台数据源', description: '连接秘密不回显；只能通过宿主秘密管理器替换引用。', path: '/api/v1/platform/datasources', columns: ['name','adapterType','parentId','orderKey','poolPolicy','secretConfigured','state','version','id'], create: true, update: true, remove: true, secretPurpose: 'DATA_SOURCE' },
};

export function RecordPage({ definition }: { readonly definition: string }) {
  if (definition === 'lifecycle') return <LifecyclePage />;
  if (definition === 'isolation-migrations') return <IsolationMigrationPage />;
  const config = definitions[definition];
  if (!config) return <section className="tenant-card"><h1>页面配置不存在</h1></section>;
  return <RecordList key={definition} definition={config} />;
}

function IsolationMigrationPage() {
  const { client, session, scopeGeneration, refreshSession } = useTenantAdminScope();
  const { tenantId = session.currentTenantId } = useParams();
  const [tenant, setTenant] = useState<Record<string, unknown> | null>(null);
  const [targetMode, setTargetMode] = useState<'SHARED' | 'DEDICATED'>('DEDICATED');
  const [sourceId, setSourceId] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [jobId, setJobId] = useState('');
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState('');
  const [generation, setGeneration] = useState(0);

  const reload = () => {
    void invokeApi(client, 'GET', '/api/v1/tenants/{tenantId}', { path: { tenantId }, query: { limit: 1 } })
      .then(value => setTenant(safeRecord(value)))
      .catch(error => reportError(error, setProblem, refreshSession));
  };
  useEffect(() => { setTenant(null); setProblem(''); reload(); }, [client, tenantId, scopeGeneration, generation]);

  async function startMigration() {
    if (!tenant || targetMode === tenant.isolationMode) return;
    setWorking(true); setProblem(''); setMessage('');
    try {
      const result = await invokeApi(client, 'POST', '/api/v1/tenants/{tenantId}/isolation-migrations', {
        path: { tenantId }, headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: { isolationMode: targetMode, expectedVersion: tenant.version, ...(sourceId.trim() ? { sourceId: sourceId.trim() } : {}) },
      });
      const job = jobIdFrom(result);
      setJobId(job ?? ''); setMessage(job ? '迁移作业已受理，目标模式将在流程完成后生效。' : '迁移请求已提交。');
      setConfirming(false); setGeneration(value => value + 1);
    } catch (error) { reportError(error, setProblem, refreshSession); }
    finally { setWorking(false); }
  }

  return <section className="page-section">
    <PageHeading title="隔离模式迁移" description="显示当前模式与版本。提交前确认目标；服务端会重新校验授权、版本、数据源和迁移状态。">
      <button className="secondary-button" disabled={!tenant || working} onClick={reload}>刷新</button>
    </PageHeading>
    {problem && <ErrorNotice message={problem} onRetry={reload} />}
    {message && <p className="status-message" role="status">{message} {jobId && <Link to={`/jobs/${encodeURIComponent(jobId)}`}>查看作业状态</Link>}</p>}
    {!tenant ? <p className="loading-line" aria-live="polite">正在读取租户…</p> : <section className="tenant-card">
      <p>租户 <code>{tenantId}</code> · 当前模式 <strong>{String(tenant.isolationMode)}</strong> · 版本 {String(tenant.version)}</p>
      <div className="filter-row"><label htmlFor="target-isolation">目标模式</label><select id="target-isolation" value={targetMode} onChange={event => setTargetMode(event.target.value as 'SHARED' | 'DEDICATED')}>
        <option value="SHARED">共享库</option><option value="DEDICATED">独立库</option>
      </select><label htmlFor="migration-source">目标数据源（可选）</label><input id="migration-source" value={sourceId} onChange={event => setSourceId(event.target.value)} autoComplete="off" />
      <button disabled={working || targetMode === tenant.isolationMode} onClick={() => setConfirming(true)}>检查并继续</button></div>
      <p className="muted">填写的数据源仅作为请求提示，最终目标须通过宿主资源目录与策略校验；留空时由宿主策略选择。UNKNOWN 作业必须先查询外部结果，不能直接重复提交。</p>
    </section>}
    <RecordList definition={definitions['isolation-migrations']!} />
    {confirming && tenant && <FocusManagedDialog labelledBy="migration-confirm-title" onClose={() => { if (!working) setConfirming(false); }}>
      <h2 id="migration-confirm-title">确认隔离模式迁移</h2><p>租户：<code>{tenantId}</code></p><p>模式：{String(tenant.isolationMode)} → {targetMode}</p><p>提交基于当前版本 {String(tenant.version)}。任何并发修改都会由服务端拒绝。</p>
      {problem && <p role="alert" className="inline-error">{problem}</p>}
      <div className="dialog-actions"><button className="secondary-button" disabled={working} onClick={() => setConfirming(false)}>返回修改</button><button disabled={working} onClick={() => void startMigration()}>{working ? '正在提交…' : '确认并创建迁移作业'}</button></div>
    </FocusManagedDialog>}
  </section>;
}

function RecordList({ definition }: { readonly definition: PageDefinition }) {
  const { client, session, scopeGeneration, host, refreshSession } = useTenantAdminScope();
  const params = useParams();
  const tenantId = params.tenantId ?? session.currentTenantId;
  const tenantScoped = definition.path.includes('{tenantId}');
  const [rows, setRows] = useState<readonly Record<string, unknown>[]>([]);
  const [search, setSearch] = useState('');
  const [localState, setLocalState] = useState('');
  const [provisioningState, setProvisioningState] = useState('');
  const [isolationMode, setIsolationMode] = useState('');
  const [appliedFilters, setAppliedFilters] = useState({ search: '', localState: '', provisioningState: '', isolationMode: '' });
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursorStack, setCursorStack] = useState<readonly (string | undefined)[]>([undefined]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [jobId, setJobId] = useState('');
  const [problem, setProblem] = useState('');
  const [dialog, setDialog] = useState<{ operation: TenantApiOperation; row?: Record<string, unknown> } | null>(null);
  const generation = useRef(0);
  const cursor = cursorStack[cursorStack.length - 1];
  const pathValues = useMemo(() => tenantScoped ? { tenantId } : {}, [tenantId, tenantScoped]);

  const reload = () => {
    const current = ++generation.current;
    setLoading(true); setProblem('');
    void invokeApi(client, 'GET', definition.path, {
      ...(tenantScoped ? { path: pathValues } : {}),
      query: {
        limit: 20,
        ...(cursor ? { cursor } : {}),
        ...(definition.path === '/api/v1/tenants' ? {
          ...(appliedFilters.search ? { search: appliedFilters.search } : {}),
          ...(appliedFilters.localState ? { localState: appliedFilters.localState } : {}),
          ...(appliedFilters.provisioningState ? { provisioningState: appliedFilters.provisioningState } : {}),
          ...(appliedFilters.isolationMode ? { isolationMode: appliedFilters.isolationMode } : {}),
        } : {}),
      },
    }).then(value => {
      if (current !== generation.current) return;
      const page = safeRecord(value);
      setRows(safeRows(value));
      setNextCursor(typeof page.nextCursor === 'string' ? page.nextCursor : null);
    }).catch(error => {
      if (current === generation.current) reportError(error, setProblem, refreshSession);
    }).finally(() => {
      if (current === generation.current) setLoading(false);
    });
  };

  useEffect(() => {
    setRows([]); setNextCursor(null); setCursorStack([undefined]);
  }, [scopeGeneration, tenantId]);

  useEffect(() => {
    reload();
    return () => { generation.current += 1; };
    // `cursor` and scope identify the exact page snapshot. `reload` is intentionally local.
  }, [client, definition.path, tenantId, cursor, scopeGeneration, refreshSession, appliedFilters]);

  const createOperation = definition.create ? findOperation('POST', definition.path) : undefined;
  const patchPath = definition.update ? pathWithRecordId(definition.path) : undefined;
  const deletePath = definition.remove ? pathWithRecordId(definition.path) : undefined;

  async function remove(row: Record<string, unknown>) {
    const isModuleRoute = definition.path === '/api/v1/tenants/{tenantId}/module-routes';
    const confirmation = isModuleRoute
      ? `确认停用 ${String(row.moduleId)} / ${String(row.alias)}？停用后新请求将无法通过此租户绑定解析；数据源数据库不会被删除。服务端仍会重新校验权限与版本。`
      : `确认删除记录 ${String(row.id)}？服务端仍会重新校验权限与版本。`;
    if (!deletePath || typeof row.id !== 'string' || !window.confirm(confirmation)) return;
    setMessage(''); setJobId('');
    try {
      await invokeApi(client, 'DELETE', deletePath, {
        ...(tenantScoped ? { path: { tenantId, recordId: row.id } } : { path: { recordId: row.id } }),
        headers: { 'If-Match': `"${String(row.version)}"` },
      });
      setMessage('变更已提交。');
      reload();
    } catch (error) { reportError(error, setProblem, refreshSession); }
  }

  async function submit(body: unknown, row?: Record<string, unknown>) {
    const operation = row && patchPath ? findOperation('PATCH', patchPath) : createOperation;
    if (!operation) return;
    setMessage(''); setJobId('');
    try {
      const result = await invokeApi(client, operation.method, operation.path, {
        ...(tenantScoped ? { path: row && patchPath ? { tenantId, recordId: row.id } : { tenantId } }
          : row && patchPath ? { path: { recordId: row.id } } : {}),
        headers: operation.method === 'POST' ? { 'Idempotency-Key': newIdempotencyKey() } : {},
        body,
      });
      const job = jobIdFrom(result);
      setDialog(null);
      setJobId(job ?? '');
      setMessage(job ? '作业已受理。' : '变更已提交。');
      reload();
    } catch (error) { reportError(error, setProblem, refreshSession); }
  }

  return <section className="page-section">
    <PageHeading title={definition.title} description={definition.description}>
      {createOperation && <button onClick={() => setDialog({ operation: createOperation })}>新建</button>}
    </PageHeading>
    {definition.path === '/api/v1/tenants' && <form className="filter-row" onSubmit={event => { event.preventDefault(); setAppliedFilters({ search: search.trim(), localState, provisioningState, isolationMode }); setCursorStack([undefined]); }}>
      <label htmlFor="tenant-search">搜索</label><input id="tenant-search" value={search} maxLength={100} onChange={event => setSearch(event.target.value)} placeholder="租户名称或标识" />
      <label htmlFor="tenant-local-state">本地状态</label><select id="tenant-local-state" value={localState} onChange={event => setLocalState(event.target.value)}><option value="">全部</option><option>ACTIVE</option><option>INACTIVE</option><option>ARCHIVED</option><option>PURGING</option><option>PURGED</option></select>
      <label htmlFor="tenant-provisioning-state">开通状态</label><select id="tenant-provisioning-state" value={provisioningState} onChange={event => setProvisioningState(event.target.value)}><option value="">全部</option><option>PENDING</option><option>PROVISIONING</option><option>READY</option><option>FAILED</option></select>
      <label htmlFor="tenant-isolation-mode">隔离模式</label><select id="tenant-isolation-mode" value={isolationMode} onChange={event => setIsolationMode(event.target.value)}><option value="">全部</option><option>SHARED</option><option>DEDICATED</option></select>
      <button type="submit">应用筛选</button><button type="button" className="secondary-button" onClick={() => { setSearch(''); setLocalState(''); setProvisioningState(''); setIsolationMode(''); setAppliedFilters({ search: '', localState: '', provisioningState: '', isolationMode: '' }); setCursorStack([undefined]); }}>清除</button>
    </form>}
    {problem && <ErrorNotice message={problem} onRetry={reload} />}
    {message && <p className="status-message" role="status">{message} {jobId && <Link to={`/jobs/${encodeURIComponent(jobId)}`}>查看作业状态</Link>}</p>}
    <div className="table-frame" aria-busy={loading}>
      {loading ? <p className="loading-line" aria-live="polite">正在读取…</p> : rows.length === 0 ? <EmptyState>当前作用域没有可显示的记录。</EmptyState> :
        <table><thead><tr>{definition.columns.map(column => <th key={column}>{fieldLabel(column)}</th>)}{(patchPath || deletePath || definition.path === '/api/v1/tenants') && <th>操作</th>}</tr></thead>
          <tbody>{rows.map((row, index) => <tr key={String(row.id ?? `${index}`)}>
            {definition.columns.map(column => <td key={column}>{column === 'value' && row.secretConfigured === true ? '[秘密已配置]' : column === 'matchedRule' && row.matchedRule === undefined ? '未发布' : formatCell(column, row[column])}</td>)}
            {(patchPath || deletePath || definition.path === '/api/v1/tenants') && <td className="row-actions">
              {definition.path === '/api/v1/tenants' && typeof row.id === 'string' && <Link className="secondary-button link-button" to={`/tenants/${encodeURIComponent(row.id)}`}>详情</Link>}
              {patchPath && <button className="secondary-button" onClick={() => setDialog({ operation: findOperation('PATCH', patchPath), row })}>编辑</button>}
              {deletePath && <button className="danger-button" onClick={() => void remove(row)}>{definition.path === '/api/v1/tenants/{tenantId}/module-routes' ? '停用' : '删除'}</button>}
            </td>}
          </tr>)}</tbody></table>}
    </div>
    <div className="pagination">
      <button className="secondary-button" disabled={cursorStack.length <= 1 || loading} onClick={() => setCursorStack(stack => stack.slice(0, -1))}>上一页</button>
      <span>每页最多20条</span>
      <button className="secondary-button" disabled={!nextCursor || loading} onClick={() => setCursorStack(stack => [...stack, nextCursor ?? undefined])}>下一页</button>
    </div>
    {dialog && <SchemaDialog operation={dialog.operation} {...(dialog.row === undefined ? {} : { row: dialog.row })}
      {...(definition.secretPurpose === undefined ? {} : { purpose: definition.secretPurpose })}
      host={host} onClose={() => setDialog(null)} onSubmit={body => submit(body, dialog.row)} />}
  </section>;
}

export function TenantDetailPage() {
  const { client, session, scopeGeneration, refreshSession } = useTenantAdminScope();
  const { tenantId = session.currentTenantId } = useParams();
  const [tenant, setTenant] = useState<Record<string, unknown> | null>(null);
  const [problem, setProblem] = useState('');
  const [message, setMessage] = useState('');
  const [jobId, setJobId] = useState('');
  const [operation, setOperation] = useState<TenantApiOperation | null>(null);
  const [movePreview, setMovePreview] = useState<Record<string, unknown> | null>(null);
  const [targetParentId, setTargetParentId] = useState('');
  const [confirmTenantId, setConfirmTenantId] = useState('');
  const [purgePreview, setPurgePreview] = useState<Record<string, unknown> | null>(null);
  const [working, setWorking] = useState(false);
  const movePreviewReturnFocus = useRef<HTMLElement | null>(null);
  const generation = useRef(0);

  const reload = () => {
    const current = ++generation.current;
    setProblem('');
    void invokeApi(client, 'GET', '/api/v1/tenants/{tenantId}', { path: { tenantId }, query: { limit: 1 } }).then(value => {
      if (current === generation.current) setTenant(safeRecord(value));
    }).catch(error => { if (current === generation.current) reportError(error, setProblem, refreshSession); });
  };
  useEffect(() => { setTenant(null); reload(); return () => { generation.current += 1; }; }, [client, tenantId, scopeGeneration]);

  async function action(name: 'activate' | 'deactivate' | 'archive' | 'restore') {
    if (!tenant) return;
    if (name === 'archive' && !window.confirm('归档会影响此租户及其子树的管理行为，是否继续？')) return;
    setWorking(true); setProblem(''); setMessage('');
    try {
      const result = await invokeApi(client, 'POST', `/api/v1/tenants/{tenantId}/${name}`, {
        path: { tenantId }, headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: { expectedVersion: tenant.version },
      });
      const job = jobIdFrom(result);
      setJobId(job ?? ''); setMessage(job ? '状态变更作业已受理。' : '状态变更已提交。');
      reload();
    } catch (error) { reportError(error, setProblem, refreshSession); }
    finally { setWorking(false); }
  }

  async function createMovePreview() {
    movePreviewReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setWorking(true); setProblem('');
    try {
      const preview = await invokeApi(client, 'POST', '/api/v1/tenants/{tenantId}/move-previews', {
        path: { tenantId }, headers: { 'Idempotency-Key': newIdempotencyKey() }, body: { targetParentId },
      });
      setMovePreview(safeRecord(preview));
    } catch (error) { reportError(error, setProblem, refreshSession); }
    finally { setWorking(false); }
  }

  async function executeMove() {
    if (!tenant || !movePreview) return;
    setWorking(true); setProblem('');
    try {
      const result = await invokeApi(client, 'POST', '/api/v1/tenants/{tenantId}/move', {
        path: { tenantId }, headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: { targetParentId: movePreview.targetParentId, planHash: movePreview.planHash, expectedVersion: tenant.version },
      });
      const job = jobIdFrom(result);
      setJobId(job ?? ''); setMessage(job ? '移动作业已受理。' : '移动结果已提交。');
      setMovePreview(null); reload();
    } catch (error) { reportError(error, setProblem, refreshSession); }
    finally { setWorking(false); }
  }

  async function requestPurgePreview() {
    if (!tenant || !window.confirm('此操作会进入不可逆清理流程。确认已检查保留期和全部子租户？')) return;
    setWorking(true); setProblem('');
    try {
      const preview = await invokeApi(client, 'POST', '/api/v1/tenants/{tenantId}/purge-previews', {
        path: { tenantId }, headers: { 'Idempotency-Key': newIdempotencyKey() }, body: { expectedVersion: tenant.version },
      });
      setPurgePreview(safeRecord(preview));
    } catch (error) { reportError(error, setProblem, refreshSession); }
    finally { setWorking(false); }
  }

  async function confirmPurge() {
    if (!tenant || !purgePreview || confirmTenantId !== tenantId) return;
    setWorking(true); setProblem('');
    try {
      const result = await invokeApi(client, 'POST', '/api/v1/tenants/{tenantId}/purge-jobs', {
        path: { tenantId }, headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: { confirmationId: purgePreview.confirmationId, confirmTenantId, expectedVersion: purgePreview.version },
      });
      const job = jobIdFrom(result);
      setJobId(job ?? ''); setMessage(job ? '清理作业已创建。' : '清理请求已提交。');
      setPurgePreview(null); setConfirmTenantId('');
    } catch (error) { reportError(error, setProblem, refreshSession); }
    finally { setWorking(false); }
  }

  if (!tenant) return <section className="page-section"><PageHeading title="租户详情" description="由服务端读取当前租户状态。" />{problem ? <ErrorNotice message={problem} onRetry={reload} /> : <p>正在读取…</p>}</section>;
  const state = String(tenant.localState ?? 'UNKNOWN');
  return <section className="page-section">
    <PageHeading title={String(tenant.name ?? '租户详情')} description={`租户标识 ${tenantId} · 版本 ${String(tenant.version)} · ${String(tenant.isolationMode ?? '隔离模式未返回')}`}>
      <Link className="secondary-button link-button" to={`/tenants/${encodeURIComponent(tenantId)}/tree`}>查看子树</Link>
      <button className="secondary-button" disabled={working} onClick={() => setOperation(findOperation('PATCH', '/api/v1/tenants/{tenantId}'))}>编辑资料</button>
    </PageHeading>
    {problem && <ErrorNotice message={problem} onRetry={reload} />}{message && <p role="status" className="status-message">{message} {jobId && <Link to={`/jobs/${encodeURIComponent(jobId)}`}>查看作业状态</Link>}</p>}
    <div className="summary-grid">
      <SummaryCard label="本地状态" value={state} />
      <SummaryCard label="开通状态" value={String(tenant.provisioningState)} />
      <SummaryCard label="有效可用" value={tenant.effectiveActive === true ? '是' : '否'} />
      <SummaryCard label="阻断祖先" value={safeDisplayValue(tenant.blockingAncestorId)} />
      <SummaryCard label="父租户" value={safeDisplayValue(tenant.parentId)} />
      <SummaryCard label="说明" value={safeDisplayValue(tenant.description)} />
    </div>
    <section className="tenant-card"><h2>生命周期操作</h2><p>服务端会重新核对权限、版本和子树状态；冲突时需要刷新页面。</p>
      <div className="action-row">
        <button disabled={working || state === 'ACTIVE'} onClick={() => void action('activate')}>启用</button>
        <button className="secondary-button" disabled={working || state !== 'ACTIVE'} onClick={() => void action('deactivate')}>停用</button>
        <button className="secondary-button" disabled={working || state === 'ARCHIVED'} onClick={() => void action('archive')}>归档</button>
        <button className="secondary-button" disabled={working || state !== 'ARCHIVED'} onClick={() => void action('restore')}>恢复</button>
        <button className="danger-button" disabled={working || state !== 'ARCHIVED'} onClick={() => void requestPurgePreview()}>申请清理预览</button>
      </div>
      <div className="action-row move-row"><label htmlFor="move-parent">移动到父租户</label><input id="move-parent" value={targetParentId} onChange={event => setTargetParentId(event.target.value)} placeholder="目标父租户ID" />
        <button className="secondary-button" disabled={working || !targetParentId} onClick={() => void createMovePreview()}>生成移动预览</button></div>
    </section>
    {operation && <SchemaDialog operation={operation} row={tenant} onClose={() => setOperation(null)} onSubmit={async body => {
      try { await invokeApi(client, 'PATCH', '/api/v1/tenants/{tenantId}', { path: { tenantId }, body }); setOperation(null); setMessage('资料已更新。'); reload(); }
      catch (error) { reportError(error, setProblem, refreshSession); throw error; }
    }} />}
    {movePreview && <FocusManagedDialog labelledBy="move-title" returnFocusTo={movePreviewReturnFocus.current} onClose={() => { if (!working) setMovePreview(null); }}>
      <h2 id="move-title">确认租户移动</h2><p>源租户：<code>{String(movePreview.sourceTenantId)}</code>；目标父租户：<code>{String(movePreview.targetParentId)}</code></p>
      <p>受影响子树：{String(movePreview.movedTenantCount)} 个租户；树版本：{String(movePreview.treeVersion)}。</p>
      <GrantImpact label="将新增的业务授权" grants={safeRows({ items: movePreview.grantExpansion })} />
      <GrantImpact label="将失效的业务授权" grants={safeRows({ items: movePreview.grantLoss })} />
      <ConfigurationImpact changes={safeRows({ items: movePreview.configurationChanges })} />
      <AdministratorImpact changes={safeRows({ items: movePreview.administratorChanges })} />
      <p className="muted">预览包含配置来源和子树管理员覆盖变化，不包含配置值或SecretRef。服务端会在提交时重新计算；期间状态变化会拒绝旧planHash并要求重新预览。</p>
      <p>预览哈希：<code>{String(movePreview.planHash)}</code></p>
      <p>预览有效期：{String(movePreview.expiresAt)}。提交时服务端仍会校验版本与planHash。</p>
      <div className="dialog-actions"><button className="secondary-button" disabled={working} onClick={() => setMovePreview(null)}>取消</button><button disabled={working} onClick={() => void executeMove()}>确认移动</button></div>
    </FocusManagedDialog>}
    {purgePreview && <FocusManagedDialog labelledBy="purge-title" onClose={() => { if (!working) { setPurgePreview(null); setConfirmTenantId(''); } }}>
      <h2 id="purge-title">二次确认不可逆清理</h2><p>最早可执行：{String(purgePreview.eligibleAt)}；确认记录有效至：{String(purgePreview.expiresAt)}。</p>
      <label htmlFor="confirm-tenant">输入租户ID {tenantId} 以确认</label><input id="confirm-tenant" value={confirmTenantId} onChange={event => setConfirmTenantId(event.target.value)} autoComplete="off" />
      <div className="dialog-actions"><button className="secondary-button" disabled={working} onClick={() => { setPurgePreview(null); setConfirmTenantId(''); }}>取消</button><button className="danger-button" disabled={working || confirmTenantId !== tenantId || new Date(String(purgePreview.eligibleAt)).getTime() > Date.now()} onClick={() => void confirmPurge()}>提交清理作业</button></div>
    </FocusManagedDialog>}
  </section>;
}

function GrantImpact({ label, grants }: { readonly label: string; readonly grants: readonly Record<string, unknown>[] }) {
  return <section className="grant-impact" aria-label={label}>
    <h3>{label} · {grants.length} 项</h3>
    {grants.length === 0 ? <p>无变化。</p> : <>
      <ul>{grants.slice(0, 10).map(grant => <li key={String(grant.id)}>
        主体 {String(grant.subjectId)} · 资源 {String(grant.resource)} · 动作 {safeDisplayValue(grant.actions)} · 目标 {String(grant.targetTenantId)}
      </li>)}</ul>
      {grants.length > 10 && <p className="muted">另有 {grants.length - 10} 项未展开；数量已包含在合计中。</p>}
    </>}
  </section>;
}

function ConfigurationImpact({ changes }: { readonly changes: readonly Record<string, unknown>[] }) {
  return <section className="grant-impact" aria-label="配置继承来源变化">
    <h3>配置继承来源变化 · {changes.length} 项</h3>
    {changes.length === 0 ? <p>无变化。</p> : <>
      <ul>{changes.slice(0, 10).map((change, index) => {
        const before = safeRecord(change.before); const after = safeRecord(change.after);
        const source = (value: Record<string, unknown>) => value.scope === 'TENANT' ? `租户 ${String(value.sourceTenantId)}` : String(value.scope ?? '未知');
        return <li key={`${String(change.tenantId)}:${String(change.namespace)}:${String(change.key)}:${index}`}>
          租户 {String(change.tenantId)} · {String(change.namespace)}/{String(change.key)}：{source(before)} → {source(after)}
          {before.secretConfigured === true || after.secretConfigured === true ? ' · 含秘密引用设置' : ''}
        </li>;
      })}</ul>
      {changes.length > 10 && <p className="muted">另有 {changes.length - 10} 项；配置值和秘密引用不会显示。</p>}
    </>}
  </section>;
}

function AdministratorImpact({ changes }: { readonly changes: readonly Record<string, unknown>[] }) {
  return <section className="grant-impact" aria-label="子树管理员范围变化">
    <h3>子树管理员范围变化 · {changes.length} 项</h3>
    {changes.length === 0 ? <p>无变化。</p> : <>
      <ul>{changes.slice(0, 10).map(change => <li key={String(change.id)}>
        管理员 {String(change.subjectId)} · 授权 {String(change.id)} · 范围租户 {String(change.scopeTenantId)} ·
        {change.direction === 'EXPANDS' ? '覆盖扩张' : '覆盖收缩'} {String(change.affectedTenantCount)} 个受影响租户 · 操作 {safeDisplayValue(change.actions)}
      </li>)}</ul>
      {changes.length > 10 && <p className="muted">另有 {changes.length - 10} 项。</p>}
    </>}
  </section>;
}

export function TenantTreePage() {
  const { client, session, scopeGeneration, refreshSession } = useTenantAdminScope();
  const { tenantId = session.currentTenantId } = useParams();
  const [relation, setRelation] = useState<'children' | 'descendants' | 'ancestors'>('children');
  const [includeSelf, setIncludeSelf] = useState(false);
  const [rows, setRows] = useState<readonly Record<string, unknown>[]>([]);
  const [parentIdsById, setParentIdsById] = useState<ReadonlyMap<string, string | undefined>>(new Map());
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursorStack, setCursorStack] = useState<readonly (string | undefined)[]>([undefined]);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState('');
  const generation = useRef(0);
  const itemRefs = useRef(new Map<string, HTMLAnchorElement>());
  const cursor = cursorStack[cursorStack.length - 1];
  const reload = () => {
    const current = ++generation.current;
    setProblem(''); setLoading(true);
    void invokeApi(client, 'GET', '/api/v1/tenants/{tenantId}/tree', { path: { tenantId }, query: { relation, includeSelf, limit: 50, ...(cursor ? { cursor } : {}) } })
      .then(value => { if (current === generation.current) {
        const pageRows = safeRows(value);
        setRows(pageRows);
        setParentIdsById(previous => {
          const next = new Map(previous);
          for (const row of pageRows) {
            if (typeof row.id === 'string') next.set(row.id, typeof row.parentId === 'string' ? row.parentId : undefined);
          }
          return next;
        });
        const page = safeRecord(value); setNextCursor(typeof page.nextCursor === 'string' ? page.nextCursor : null);
      } })
      .catch(error => { if (current === generation.current) reportError(error, setProblem, refreshSession); })
      .finally(() => { if (current === generation.current) setLoading(false); });
  };
  useEffect(() => { setCursorStack([undefined]); setRows([]); setParentIdsById(new Map()); setNextCursor(null); setCollapsed(new Set()); }, [tenantId, relation, includeSelf, scopeGeneration]);
  useEffect(() => { reload(); return () => { generation.current += 1; }; }, [client, tenantId, relation, includeSelf, cursor, scopeGeneration]);
  const visibleRows = rows.filter(row => {
    return !isHiddenByCollapsedAncestor(typeof row.parentId === 'string' ? row.parentId : undefined, collapsed, parentIdsById);
  });
  function onTreeKeyDown(event: KeyboardEvent<HTMLAnchorElement>, tenant: Record<string, unknown>, index: number) {
    const movement = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : event.key === 'Home' ? 'first' : event.key === 'End' ? 'last' : undefined;
    if (movement !== undefined) {
      event.preventDefault();
      const nextIndex = movement === 'first' ? 0 : movement === 'last' ? visibleRows.length - 1 : Math.max(0, Math.min(visibleRows.length - 1, index + movement));
      itemRefs.current.get(String(visibleRows[nextIndex]?.id))?.focus();
    }
    if (relation === 'descendants' && event.key === 'ArrowRight' && tenant.leaf !== true && collapsed.has(String(tenant.id))) {
      event.preventDefault(); setCollapsed(current => new Set([...current].filter(id => id !== String(tenant.id))));
    }
    if (relation === 'descendants' && event.key === 'ArrowLeft' && tenant.leaf !== true && !collapsed.has(String(tenant.id))) {
      event.preventDefault(); setCollapsed(current => new Set([...current, String(tenant.id)]));
    }
  }
  return <section className="page-section"><PageHeading title="租户树" description="关系类型和includeSelf明确传给服务端；当前节点路径不能替代授权检查。" />
    <div className="filter-row"><label htmlFor="tree-relation">关系</label><select id="tree-relation" value={relation} onChange={event => setRelation(event.target.value as typeof relation)}>
      <option value="children">直接子租户</option><option value="descendants">全部后代</option><option value="ancestors">祖先路径</option></select>
      <label className="check-control"><input type="checkbox" checked={includeSelf} onChange={event => setIncludeSelf(event.target.checked)} />包括当前租户</label></div>
    {problem && <ErrorNotice message={problem} onRetry={reload} />}
    <div className="tree-panel" role="tree" aria-label="租户层级" aria-busy={loading} onKeyDown={event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End') event.preventDefault(); }}>
      {visibleRows.map((tenant, index) => <Link role="treeitem" aria-level={Number(tenant.depth ?? 0) + 1} aria-expanded={relation === 'descendants' && tenant.leaf !== true ? !collapsed.has(String(tenant.id)) : undefined} tabIndex={index === 0 ? 0 : -1} ref={element => { if (element) itemRefs.current.set(String(tenant.id), element); else itemRefs.current.delete(String(tenant.id)); }} onKeyDown={event => onTreeKeyDown(event, tenant, index)} key={String(tenant.id)} to={`/tenants/${encodeURIComponent(String(tenant.id))}`} className="tree-row" style={{ paddingInlineStart: `${Math.min(Number(tenant.depth ?? 0), 8) * 20 + 12}px` }}>
        <span className="tree-bullet" aria-hidden="true">{relation !== 'descendants' || tenant.leaf === true ? '•' : collapsed.has(String(tenant.id)) ? '▸' : '▾'}</span><strong>{String(tenant.name ?? tenant.id)}</strong><code>{String(tenant.id)}</code><span className="state-pill">本地 {String(tenant.localState)} · {tenant.effectiveActive === true ? '有效' : '受阻'}{typeof tenant.blockingAncestorId === 'string' ? `（祖先 ${tenant.blockingAncestorId}）` : ''}</span>
      </Link>)}
      {!rows.length && !problem && !loading && <EmptyState>当前关系范围没有租户记录。</EmptyState>}
      {loading && <p className="loading-line" aria-live="polite">正在读取层级…</p>}
    </div>
    <div className="pagination"><button className="secondary-button" disabled={cursorStack.length <= 1 || loading} onClick={() => setCursorStack(stack => stack.slice(0, -1))}>上一页</button><span>每页最多50条</span><button className="secondary-button" disabled={!nextCursor || loading} onClick={() => setCursorStack(stack => [...stack, nextCursor ?? undefined])}>下一页</button></div>
  </section>;
}

export function AuditPage() {
  const { client, session, scopeGeneration, refreshSession } = useTenantAdminScope();
  const { tenantId = session.currentTenantId } = useParams();
  const [rows, setRows] = useState<readonly Record<string, unknown>[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursorStack, setCursorStack] = useState<readonly (string | undefined)[]>([undefined]);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [eventTypeFilter, setEventTypeFilter] = useState('');
  const [fromFilter, setFromFilter] = useState('');
  const [toFilter, setToFilter] = useState('');
  const [appliedFilters, setAppliedFilters] = useState({ action: '', eventType: '', from: '', to: '' });
  const generation = useRef(0);
  const cursor = cursorStack[cursorStack.length - 1];
  const reload = () => {
    const current = ++generation.current;
    setProblem(''); setLoading(true);
    void invokeApi(client, 'GET', '/api/v1/tenants/{tenantId}/audit', { path: { tenantId }, query: {
      limit: 50, ...(cursor ? { cursor } : {}),
      ...(appliedFilters.action ? { action: appliedFilters.action } : {}),
      ...(appliedFilters.eventType ? { eventType: appliedFilters.eventType } : {}),
      ...(appliedFilters.from ? { from: new Date(appliedFilters.from).toISOString() } : {}),
      ...(appliedFilters.to ? { to: new Date(appliedFilters.to).toISOString() } : {}),
    } }).then(value => {
      if (current === generation.current) { setRows(safeRows(value)); const page = safeRecord(value); setNextCursor(typeof page.nextCursor === 'string' ? page.nextCursor : null); }
    }).catch(error => { if (current === generation.current) reportError(error, setProblem, refreshSession); })
      .finally(() => { if (current === generation.current) setLoading(false); });
  };
  useEffect(() => { setCursorStack([undefined]); setRows([]); setNextCursor(null); }, [client, tenantId, scopeGeneration]);
  useEffect(() => { setRows([]); setProblem(''); reload(); return () => { generation.current += 1; }; }, [client, tenantId, cursor, scopeGeneration, appliedFilters]);
  return <section className="page-section"><PageHeading title="审计记录" description="只展示授权审计投影；requestId、payload、token和连接信息不会显示。" />
    {problem && <ErrorNotice message={problem} onRetry={reload} />}
    <form className="filter-row" onSubmit={event => { event.preventDefault(); setCursorStack([undefined]); setAppliedFilters({ action: actionFilter.trim(), eventType: eventTypeFilter.trim(), from: fromFilter, to: toFilter }); }}>
      <label htmlFor="audit-action">动作</label><input id="audit-action" value={actionFilter} maxLength={160} onChange={event => setActionFilter(event.target.value)} />
      <label htmlFor="audit-event-type">事件类型</label><input id="audit-event-type" value={eventTypeFilter} maxLength={160} onChange={event => setEventTypeFilter(event.target.value)} />
      <label htmlFor="audit-from">开始时间</label><input id="audit-from" type="datetime-local" value={fromFilter} onChange={event => setFromFilter(event.target.value)} />
      <label htmlFor="audit-to">结束时间</label><input id="audit-to" type="datetime-local" value={toFilter} onChange={event => setToFilter(event.target.value)} />
      <button type="submit">筛选记录</button><button type="button" className="secondary-button" onClick={() => { setActionFilter(''); setEventTypeFilter(''); setFromFilter(''); setToFilter(''); setAppliedFilters({ action: '', eventType: '', from: '', to: '' }); setCursorStack([undefined]); }}>清除</button>
    </form>
    {loading && <p className="loading-line" aria-live="polite">正在读取审计记录…</p>}
    <div className="audit-list">{rows.map((row, index) => <article className="audit-row" key={String(row.eventId ?? row.id ?? index)}>
      {safeFields(row).map(([key,value]) => <div key={key}><span>{fieldLabel(key)}</span><strong>{safeDisplayValue(value)}</strong></div>)}
    </article>)}{!rows.length && !problem && !loading && <EmptyState>当前租户没有可读取的审计记录。</EmptyState>}</div>
    <div className="pagination"><button className="secondary-button" disabled={cursorStack.length <= 1 || loading} onClick={() => setCursorStack(stack => stack.slice(0, -1))}>上一页</button><span>每页最多50条</span><button className="secondary-button" disabled={!nextCursor || loading} onClick={() => setCursorStack(stack => [...stack, nextCursor ?? undefined])}>下一页</button></div>
  </section>;
}

export function JobPage() {
  const { client, refreshSession } = useTenantAdminScope();
  const params = useParams();
  const navigate = useNavigate();
  const [jobId, setJobId] = useState(params.jobId === 'lookup' ? '' : params.jobId ?? '');
  const [job, setJob] = useState<Record<string, unknown> | null>(null);
  const [problem, setProblem] = useState('');
  const generation = useRef(0);
  const reload = (id = jobId) => {
    const current = ++generation.current;
    if (!id.trim()) { setProblem('请输入作业ID。'); return; }
    setProblem(''); setJob(null);
    void invokeApi(client, 'GET', '/api/v1/jobs/{jobId}', { path: { jobId: id.trim() }, query: { limit: 20 } }).then(value => {
      if (current === generation.current) setJob(safeRecord(value));
    }).catch(error => { if (current === generation.current) reportError(error, setProblem, refreshSession); });
  };
  useEffect(() => { if (params.jobId && params.jobId !== 'lookup') reload(params.jobId); }, [client, params.jobId]);
  return <section className="page-section"><PageHeading title="后台作业" description="刷新后重新读取持久状态。UNKNOWN需要对账；此页面不会盲目重复副作用。" />
    <form className="filter-row" onSubmit={event => { event.preventDefault(); navigate(`/jobs/${encodeURIComponent(jobId)}`); reload(jobId); }}>
      <label htmlFor="job-id">作业ID</label><input id="job-id" value={jobId} onChange={event => setJobId(event.target.value)} required />
      <button type="submit">查询作业</button><button type="button" className="secondary-button" onClick={() => reload()}>刷新状态</button>
    </form>
    {problem && <ErrorNotice message={problem} onRetry={() => reload()} />}
    {job && <section className="tenant-card job-card"><h2>{String(job.type ?? '作业')} · {String(job.state)}</h2>
      <div className="summary-grid"><SummaryCard label="作业ID" value={String(job.id)} /><SummaryCard label="步骤" value={safeDisplayValue(job.step)} /><SummaryCard label="尝试次数" value={safeDisplayValue(job.attempt)} /><SummaryCard label="版本" value={safeDisplayValue(job.version)} /></div>
      {job.error !== undefined && job.error !== null && <p className="inline-error">{safeDisplayValue(safeRecord(job.error).code ?? job.error)}</p>}
      <p className="muted">请求标识：{String(job.requestId)}</p></section>}
  </section>;
}

function LifecyclePage() { return <TenantDetailPage />; }

function SchemaDialog({ operation, row, purpose, host, onClose, onSubmit }: {
  readonly operation: TenantApiOperation;
  readonly row?: Record<string, unknown>;
  readonly purpose?: 'CONFIG' | 'DATA_SOURCE' | 'THIRD_PARTY_MAPPING';
  readonly host?: ReturnType<typeof useTenantAdminScope>['host'];
  readonly onClose: () => void;
  readonly onSubmit: (body: unknown) => void | Promise<void>;
}) {
  const schema = tenantApiRequestBodySchema(operation);
  const properties = formProperties(operation);
  const required = new Set(formRequired(operation));
  const initial: Record<string, unknown> = {};
  for (const [name, definition] of Object.entries(properties)) {
    if (name === 'expectedVersion' && row?.version !== undefined) initial[name] = row.version;
    else if (row && Object.hasOwn(row, name)) initial[name] = row[name];
    else if (definition.default !== undefined) initial[name] = definition.default;
    else if (name === 'includeDescendants' || name === 'isDefault') initial[name] = false;
  }
  const [values, setValues] = useState(initial);
  const [jsonDrafts, setJsonDrafts] = useState<Record<string, string>>(() => Object.fromEntries(
    Object.entries(properties)
      .filter(([name, definition]) => name === 'value' || schemaControl(definition) === 'json')
      .map(([name]) => [name, initial[name] === undefined ? '' : JSON.stringify(initial[name])]),
  ));
  const [secretSelected, setSecretSelected] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>({});
  const secretRef = useRef<string | null>(null);
  const baseline = useRef(initial);
  const editorId = useId();
  const { registerUnsavedEdit, session, tenants, searchTenants, switchTenant } = useTenantAdminScope();
  const [switchTargetId, setSwitchTargetId] = useState('');
  const [scopeSearchText, setScopeSearchText] = useState('');
  const [scopeSearchBusy, setScopeSearchBusy] = useState(false);
  const dirty = Boolean(secretRef.current) || Object.keys(fieldErrors).length > 0
    || Object.entries(values).some(([name, value]) => !sameValue(value, baseline.current[name]));
  useEffect(() => {
    registerUnsavedEdit(editorId, dirty);
    return () => registerUnsavedEdit(editorId, false);
  }, [dirty, editorId, registerUnsavedEdit]);

  async function chooseSecret() {
    if (!purpose || !host?.selectSecretRef) { setFormError('宿主未配置秘密库选择器。'); return; }
    try {
      const selected = await host.selectSecretRef(purpose);
      secretRef.current = selected;
      setSecretSelected(Boolean(selected));
      setFormError('');
    } catch { setFormError('秘密库选择失败，请重试。'); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (Object.keys(fieldErrors).length > 0) {
      setFormError('有必填项或字段格式不正确。');
      return;
    }
    const changedValues = row
      ? Object.fromEntries(Object.entries(values).filter(([name, value]) => name === 'expectedVersion' || !sameValue(value, baseline.current[name])))
      : { ...values };
    const body = { ...changedValues, ...(secretRef.current ? { secretRef: secretRef.current, ...(Object.hasOwn(properties,'mode') ? { mode: 'SET' } : {}) } : {}) };
    const parsed = schema?.safeParse(body);
    if (parsed && !parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0];
        if (typeof key === 'string' && !next[key]) next[key] = '请检查此字段。';
      }
      setFieldErrors(next); setFormError('有必填项或字段格式不正确。'); return;
    }
    setSubmitting(true);
    setFormError('');
    try { await onSubmit(parsed?.success ? parsed.data : body); }
    catch (error) { setFormError(errorMessage(error)); }
    finally { setSubmitting(false); }
  }

  async function switchScopeFromEditor() {
    if (!switchTargetId || switchTargetId === session.currentTenantId) return;
    try {
      // 模态表单会遮挡侧栏选择器，因此在表单内提供同一条经授权的切换路径。
      await switchTenant(switchTargetId);
    } catch {
      setFormError('租户切换失败，请刷新后重试。');
    }
  }

  async function searchScopeOptions() {
    setScopeSearchBusy(true);
    try { await searchTenants(scopeSearchText); }
    catch { setFormError('无法搜索可管理租户，请重试。'); }
    finally { setScopeSearchBusy(false); }
  }

  return <FocusManagedDialog className="form-dialog" labelledBy="form-title" onClose={() => { if (!submitting) onClose(); }}>
      <header><div><p className="eyebrow">{row ? '更新记录' : '新建记录'}</p><h2 id="form-title">{operation.operationId}</h2></div><button className="icon-button" aria-label="关闭" disabled={submitting} onClick={onClose}>关闭</button></header>
      <div className="scope-switch-in-dialog">
        <label htmlFor={`${editorId}-scope-search`}>搜索可管理租户</label>
        <input id={`${editorId}-scope-search`} value={scopeSearchText} maxLength={100} onChange={event => setScopeSearchText(event.target.value)} />
        <button type="button" className="secondary-button" disabled={submitting || scopeSearchBusy} onClick={() => void searchScopeOptions()}>{scopeSearchBusy ? '搜索中…' : '查找租户'}</button>
        <label htmlFor={`${editorId}-scope-switch`}>切换到租户</label>
        <select id={`${editorId}-scope-switch`} value={switchTargetId} onChange={event => setSwitchTargetId(event.target.value)}>
          <option value="">保持当前租户</option>
          {tenants.filter(tenant => tenant.id !== session.currentTenantId).map(tenant => <option key={String(tenant.id)} value={String(tenant.id)}>{String(tenant.name ?? tenant.id)}</option>)}
        </select>
        <button type="button" className="secondary-button" disabled={submitting || !switchTargetId} onClick={() => void switchScopeFromEditor()}>切换并放弃草稿</button>
      </div>
      <form onSubmit={submit} noValidate>
        {Object.entries(properties).filter(([name, definition]) => !definition.readOnly && name !== 'secretRef').map(([name, definition], index) => {
          const label = fieldLabel(name);
          const fieldId = `${editorId}-${name}`;
          const value = values[name];
          const isRequired = required.has(name);
          const control = name === 'value' ? 'json' : schemaControl(definition);
          return <label className="form-field" key={name}>
            <span>{label}{isRequired && <b aria-hidden="true"> *</b>}</span>
            {control === 'enum' ? <select id={fieldId} value={value === undefined ? '' : String(value)} onChange={event => setValues(current => ({ ...current, [name]: event.target.value }))} aria-invalid={Boolean(fieldErrors[name])}>
              <option value="">请选择</option>{(definition.enum as unknown[]).map(option => <option key={String(option)} value={String(option)}>{String(option)}</option>)}
            </select> : control === 'boolean' ? <input id={fieldId} type="checkbox" checked={value === true} aria-invalid={Boolean(fieldErrors[name])} onChange={event => setValues(current => ({ ...current, [name]: event.target.checked }))} />
              : control === 'json' ? <textarea id={fieldId} value={jsonDrafts[name] ?? ''} onChange={event => {
                const raw = event.target.value;
                setJsonDrafts(current => ({ ...current, [name]: raw }));
                try {
                  const parsedValue = raw === '' ? undefined : JSON.parse(raw);
                  setValues(current => ({ ...current, [name]: parsedValue }));
                  setFieldErrors(current => removeKey(current,name));
                }
                catch { setFieldErrors(current => ({ ...current, [name]: '请输入有效JSON。' })); }
              }} rows={4} spellCheck={false} />
              : <input id={fieldId} data-dialog-autofocus={index === 0 ? '' : undefined} type={definition.format === 'date-time' ? 'datetime-local' : 'text'} inputMode={control === 'number' ? 'numeric' : undefined}
                  value={value === undefined || value === null ? '' : definition.format === 'date-time' ? toLocalDateTime(String(value)) : String(value)} placeholder={isRequired ? '必填' : '可留空'} aria-invalid={Boolean(fieldErrors[name])}
                  onChange={event => {
                    const raw = event.target.value;
                    let next: unknown = raw;
                    if (control === 'number') next = raw === '' ? undefined : Number(raw);
                    else if (definition.format === 'date-time' && raw !== '') next = new Date(raw).toISOString();
                    else if (definition.type instanceof Array && definition.type.includes('null') && raw === '') next = null;
                    else if (raw === '' && !isRequired) next = undefined;
                    setValues(current => ({ ...current, [name]: next })); setFieldErrors(current => removeKey(current,name));
                  }} />}
            {fieldErrors[name] && <small className="field-error">{fieldErrors[name]}</small>}
          </label>;
        })}
        {Object.hasOwn(properties,'secretRef') && <div className="form-field secret-picker"><span>秘密引用</span>
          <button type="button" className="secondary-button" disabled={submitting} onClick={() => void chooseSecret()}>{secretSelected ? '已从宿主秘密库选择' : '从宿主秘密库选择'}</button>
          <small>引用值不会显示在页面、列表或错误信息中；提交成功或取消后即清除。</small>
        </div>}
        {formError && <div className="form-error-summary" role="alert"><p className="inline-error">{formError}</p>
          {Object.keys(fieldErrors).length > 0 && <ul>{Object.entries(fieldErrors).map(([name, message]) => <li key={name}><a href={`#${editorId}-${name}`} onClick={event => {
            event.preventDefault(); document.getElementById(`${editorId}-${name}`)?.focus();
          }}>{fieldLabel(name)}：{message}</a></li>)}</ul>}
        </div>}
        <div className="dialog-actions"><button className="secondary-button" type="button" disabled={submitting} onClick={onClose}>取消</button><button type="submit" disabled={submitting}>{submitting ? '正在保存…' : row ? '保存变更' : '创建'}</button></div>
      </form>
  </FocusManagedDialog>;
}

function FocusManagedDialog({ labelledBy, onClose, className = '', returnFocusTo = null, children }: {
  readonly labelledBy: string;
  readonly onClose: () => void;
  readonly className?: string;
  readonly returnFocusTo?: HTMLElement | null;
  readonly children: ReactNode;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useIsomorphicLayoutEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const background = document.querySelector<HTMLElement>('.tenant-layout');
    const previousInert = background?.inert ?? false;
    const previousAriaHidden = background?.getAttribute('aria-hidden') ?? null;
    if (background) {
      background.inert = true;
      background.setAttribute('aria-hidden', 'true');
    }
    const initial = dialogRef.current?.querySelector<HTMLElement>('[data-dialog-autofocus],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[href]');
    initial?.focus();
    return () => {
      if (background) {
        background.inert = previousInert;
        if (previousAriaHidden === null) background.removeAttribute('aria-hidden');
        else background.setAttribute('aria-hidden', previousAriaHidden);
      }
      (returnFocusTo?.isConnected ? returnFocusTo : previous)?.focus();
    };
  }, []);
  if (typeof document === 'undefined') return null;
  return createPortal(<div className="tenant-ui overlay" onMouseDown={event => { if (event.target === event.currentTarget) closeRef.current(); }}>
    <section ref={dialogRef} className={`tenant-dialog ${className}`.trim()} role="dialog" aria-modal="true" aria-labelledby={labelledBy} onKeyDown={event => {
      if (event.key === 'Escape') closeRef.current();
      if (event.key === 'Tab') trapFocus(event);
    }}>{children}</section>
  </div>, document.body);
}

function formProperties(operation: TenantApiOperation): Record<string, Record<string, unknown>> {
  const schema = operation.requestBody?.content?.['application/json']?.schema;
  if (!schema) return {};
  const resolved = resolveSchema(schema);
  return safeRecord(resolved.properties) as Record<string, Record<string, unknown>>;
}

function formRequired(operation: TenantApiOperation): readonly string[] {
  const schema = operation.requestBody?.content?.['application/json']?.schema;
  if (!schema) return [];
  const required = resolveSchema(schema).required;
  return Array.isArray(required) ? required.filter((name): name is string => typeof name === 'string') : [];
}

function resolveSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const ref = schema.$ref;
  if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
    const name = ref.slice('#/components/schemas/'.length);
    const schemas = safeRecord(safeRecord(tenantApiOpenApi.components).schemas);
    return safeRecord(schemas[name]);
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.reduce<Record<string, unknown>>((merged, part) => {
      const resolved = resolveSchema(safeRecord(part));
      return { ...merged, ...resolved, properties: { ...safeRecord(merged.properties), ...safeRecord(resolved.properties) }, required: [...(Array.isArray(merged.required) ? merged.required : []), ...(Array.isArray(resolved.required) ? resolved.required : [])] };
    }, { ...schema });
  }
  return schema;
}

function schemaControl(definition: Record<string, unknown>): 'enum' | 'boolean' | 'number' | 'json' | 'text' {
  if (Array.isArray(definition.enum)) return 'enum';
  if (definition.type === 'boolean') return 'boolean';
  if (definition.type === 'integer' || definition.type === 'number') return 'number';
  if (definition.type === 'array' || definition.type === 'object') return 'json';
  if (Array.isArray(definition.type) && (definition.type.includes('array') || definition.type.includes('object'))) return 'json';
  return 'text';
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function toLocalDateTime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0,16);
}

function pathWithRecordId(path: string): string { return `${path}/{recordId}`; }

function errorMessage(error: unknown): string {
  if (error instanceof TenantApiClientError) {
    if (error.status === 401) return '登录已失效，请通过宿主身份服务重新登录。';
    if (error.status === 403 || error.status === 404) return '当前账号无权访问此内容，或内容不存在。';
    if (error.status === 409) return '数据已发生变化，请重新载入后再试。';
    if (error.status === 422) return '有字段不符合接口要求，请检查表单后重试。';
    if (error.status === 0 || error.status >= 500) return `服务暂不可用。请求标识：${error.requestId ?? '未返回'}`;
    return `${error.code} · 请求标识：${error.requestId ?? '未返回'}`;
  }
  return '请求未完成，请刷新状态后再试。';
}

function reportError(error: unknown, setProblem: (message: string) => void, refreshSession: () => Promise<void>) {
  if (error instanceof TenantApiClientError && error.status === 401) void refreshSession();
  setProblem(errorMessage(error));
}

function jobIdFrom(value: unknown): string | undefined {
  const record = safeRecord(value);
  const jobStates = new Set(['PENDING','RUNNING','BLOCKED_AUTH','CONFLICT','UNKNOWN','FAILED','COMPLETED']);
  return typeof record.id === 'string' && typeof record.requestId === 'string'
    && (typeof record.type === 'string' || typeof record.step === 'string' || typeof record.attempt === 'number' || jobStates.has(String(record.state)))
    ? record.id : undefined;
}

function PageHeading({ title, description, children }: { readonly title: string; readonly description: string; readonly children?: ReactNode }) {
  return <header className="page-heading"><div><p className="eyebrow">TENANT CONTROL PLANE</p><h1>{title}</h1><p>{description}</p></div><div className="heading-actions">{children}</div></header>;
}

function ErrorNotice({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return <section className="error-notice" role="alert"><div><strong>操作未完成</strong><p>{message}</p></div><button className="secondary-button" onClick={onRetry}>重新读取</button></section>;
}

function EmptyState({ children }: { readonly children: ReactNode }) { return <div className="empty-state">{children}</div>; }
function SummaryCard({ label, value }: { readonly label: string; readonly value: string }) { return <article className="summary-card"><span>{label}</span><strong>{value}</strong></article>; }

function fieldLabel(name: string): string {
  const labels: Readonly<Record<string,string>> = {
    id:'标识', name:'名称', description:'说明', parentId:'父租户/父项', localState:'本地状态', provisioningState:'开通状态',
    effectiveActive:'有效可用', isolationMode:'隔离模式', version:'版本', orderKey:'排序键', subjectId:'主体标识', state:'状态',
    targetTenantId:'目标租户', resource:'资源', actions:'动作', includeDescendants:'包含后代', expiresAt:'有效期至',
    type:'类型', namespace:'命名空间', key:'配置键', mode:'设置模式', value:'配置值', secretConfigured:'已配置秘密引用',
    systemCode:'系统编码', systemName:'系统名称', externalTenantId:'外部租户ID', externalTenantCode:'外部租户编码', externalTenantName:'外部租户名称',
    moduleId:'模块ID', alias:'路由别名', sourceId:'数据源ID', matchedRule:'实际匹配规则', fallbackOrder:'回退顺序', isDefault:'设为默认', poolOverride:'连接池覆盖',
    code:'编码', label:'显示名称', clientType:'客户端类型', pagePath:'页面路径', adapterType:'数据源适配器', poolPolicy:'连接池策略',
    managementActions:'管理动作', requestId:'请求标识', jobId:'作业ID', attempt:'尝试次数', step:'当前步骤', depth:'层级',
    sourceScope:'来源范围', sourceTenantId:'来源租户', inheritancePath:'继承路径', configVersion:'配置版本', originNodeId:'来源节点',
    createdAt:'创建时间', updatedAt:'更新时间', leaf:'末级租户', blockingAncestorId:'阻断祖先', glyph:'图标标识', icon:'图标',
  };
  return labels[name] ?? name;
}

function formatCell(key: string, value: unknown): string {
  if (/secretref|password|token|credential|connectionstring|hash/i.test(key)) return '已隐藏';
  return safeDisplayValue(value);
}

function removeKey(values: Readonly<Record<string,string>>, key: string): Readonly<Record<string,string>> {
  const next = { ...values }; delete next[key]; return next;
}

function trapFocus(event: KeyboardEvent<HTMLElement>) {
  const root = event.currentTarget;
  const controls = Array.from(root.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[href]'));
  if (!controls.length) return;
  const first = controls[0]; const last = controls[controls.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
}
