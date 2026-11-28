import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

function fixture(name: string): string {
  const value = process.env[`TENANT_E2E_${name}`];
  if (!value?.trim()) throw new Error(`Missing real-backend E2E fixture: TENANT_E2E_${name}`);
  return value.trim();
}

function apiPath(page: Page, method: string, suffix: string) {
  return page.waitForRequest(request => request.method() === method && new URL(request.url()).pathname.endsWith(suffix));
}

async function openTenant(page: Page, tenantId: string, section = '') {
  await page.goto(`/tenants/${encodeURIComponent(tenantId)}${section}`);
  await expect(page.getByRole('main')).toBeVisible();
}

test.describe('tenant management browser acceptance against a real host and database', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    const status = await page.evaluate(async () => (await fetch('/_e2e/sign-in', { method: 'POST', credentials: 'same-origin' })).status);
    expect(status).toBe(201);
  });

  test('E01 expires the host session and delegates sign-in without collecting credentials', async ({ page, context }) => {
    await page.goto('/tenants');
    await expect(page.getByRole('heading', { name: '租户目录' })).toBeVisible();
    await page.getByRole('button', { name: '退出' }).click();
    await expect(page.getByRole('heading', { name: '租户管理控制台' })).toBeVisible();
    await expect(page.getByRole('button', { name: '通过宿主身份登录' })).toBeVisible();
    await context.clearCookies();
    await page.goto('/tenants');
    await expect(page.getByRole('heading', { name: '租户管理控制台' })).toBeVisible();
    await expect(page.getByLabel(/密码|token|访问密钥/i)).toHaveCount(0);
  });

  test('E02 searches the authorized tenant page, creates a child, and reloads its persisted detail', async ({ page }) => {
    const parentId = fixture('CREATE_PARENT_ID');
    const uniqueName = `e2e-${randomUUID()}`;
    await page.goto('/tenants');
    await page.getByRole('textbox', { name: '搜索', exact: true }).fill(fixture('TENANT_SEARCH'));
    const searchRequest = apiPath(page, 'GET', '/api/v1/tenants');
    await page.getByRole('button', { name: '应用筛选' }).click();
    expect(new URL((await searchRequest).url()).searchParams.get('search')).toBe(fixture('TENANT_SEARCH'));
    await page.getByRole('textbox', { name: '搜索', exact: true }).fill('');
    await page.getByRole('button', { name: '应用筛选' }).click();
    await page.getByRole('button', { name: '新建' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('名称').fill(uniqueName);
    await dialog.getByLabel('隔离模式').selectOption('SHARED');
    await dialog.getByLabel('父租户/父项').fill(parentId);
    const createRequest = apiPath(page, 'POST', '/api/v1/tenants');
    await dialog.getByRole('button', { name: '创建' }).click();
    const request = await createRequest;
    expect(request.postDataJSON()).toMatchObject({ name: uniqueName, parentId, isolationMode: 'SHARED' });
    expect(request.headers()['idempotency-key']).toBeTruthy();
    const createResponse = await request.response();
    if (!createResponse) throw new Error('Tenant create response was not received');
    const createBody = await createResponse.json();
    expect(createResponse.status(), JSON.stringify({ body: createBody, request: request.postDataJSON() })).toBe(201);
    expect(createBody).toMatchObject({ name: uniqueName, parentId, localState: 'INACTIVE', effectiveActive: false });
    expect(['PENDING', 'PROVISIONING']).toContain((createBody as { provisioningState?: unknown }).provisioningState);
    await expect(dialog).toHaveCount(0);
    await page.getByRole('textbox', { name: '搜索', exact: true }).fill(uniqueName);
    await page.getByRole('button', { name: '应用筛选' }).click();
    await expect(page.getByRole('cell', { name: uniqueName })).toBeVisible();
    const createdTenantId = String((createBody as { id: unknown }).id);
    const detailLink = page.getByRole('link', { name: '详情' }).last();
    await expect(detailLink).toHaveAttribute('href', `/tenants/${createdTenantId}`);
    await detailLink.click();
    await expect(page).toHaveURL(new RegExp(`/tenants/${createdTenantId}$`));
    const detailReadback = await page.evaluate(async tenantId => {
      const response = await fetch(`/api/v1/tenants/${encodeURIComponent(tenantId)}?limit=1`, { credentials: 'same-origin' });
      return { status: response.status, body: await response.text() };
    }, createdTenantId);
    expect(detailReadback.status, detailReadback.body).toBe(200);
    expect(JSON.parse(detailReadback.body)).toMatchObject({ id: createdTenantId, name: uniqueName });
    await expect(page.getByRole('heading', { name: uniqueName })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: uniqueName })).toBeVisible();
  });

  test('E03 previews a subtree move, confirms its plan hash, and reads the persisted outcome', async ({ page }) => {
    const tenantId = fixture('MOVE_TENANT_ID');
    const targetParentId = fixture('MOVE_TARGET_PARENT_ID');
    await openTenant(page, tenantId);
    await page.getByLabel('移动到父租户').fill(targetParentId);
    const previewRequest = apiPath(page, 'POST', '/move-previews');
    await page.getByRole('button', { name: '生成移动预览' }).click();
    const preview = await previewRequest;
    expect(preview.postDataJSON()).toMatchObject({ targetParentId });
    const previewResponse = await preview.response();
    if (!previewResponse) throw new Error('Move preview response was not received');
    const previewDto = await previewResponse.json() as { sourceTenantId: string; targetParentId: string; planHash: string; movedTenantCount: number; treeVersion: number;
      configurationChanges: { tenantId: string; namespace: string; key: string }[];
      administratorChanges: { subjectId: string; direction: string }[] };
    expect(previewDto).toMatchObject({ sourceTenantId: tenantId, targetParentId, movedTenantCount: expect.any(Number), treeVersion: expect.any(Number) });
    expect(Array.isArray(previewDto.configurationChanges)).toBe(true);
    expect(Array.isArray(previewDto.administratorChanges)).toBe(true);
    expect(previewDto.configurationChanges.length).toBeGreaterThan(0);
    expect(previewDto.administratorChanges.length).toBeGreaterThan(0);
    expect(JSON.stringify(previewDto)).not.toMatch(/"(?:setting|secretRef)"\s*:/);
    const confirmation = page.getByRole('dialog', { name: '确认租户移动' });
    await expect(confirmation).toContainText(tenantId);
    await expect(confirmation).toContainText(String(previewDto.movedTenantCount));
    await expect(confirmation).toContainText(String(previewDto.treeVersion));
    const configImpact = confirmation.getByRole('region', { name: '配置继承来源变化' });
    await expect(configImpact).toBeVisible();
    await expect(configImpact).toContainText(`${previewDto.configurationChanges[0]!.namespace}/${previewDto.configurationChanges[0]!.key}`);
    const administratorImpact = confirmation.getByRole('region', { name: '子树管理员范围变化' });
    await expect(administratorImpact).toBeVisible();
    await expect(administratorImpact).toContainText(previewDto.administratorChanges[0]!.subjectId);
    await expect(administratorImpact).toContainText(previewDto.administratorChanges[0]!.direction === 'EXPANDS' ? '覆盖扩张' : '覆盖收缩');
    await expect(confirmation.locator('code').filter({ hasText: previewDto.planHash })).toHaveText(previewDto.planHash);
    const moveRequest = apiPath(page, 'POST', '/move');
    await confirmation.getByRole('button', { name: '确认移动' }).click();
    const request = await moveRequest;
    expect(request.postDataJSON()).toMatchObject({ targetParentId, planHash: expect.any(String), expectedVersion: expect.any(Number) });
    expect(request.headers()['idempotency-key']).toBeTruthy();
    const moveResponse = await request.response();
    if (!moveResponse) throw new Error('Move response was not received');
    const moveOutcome = await moveResponse.json() as { id?: unknown; state?: unknown; requestId?: unknown };
    expect([200, 202]).toContain(moveResponse.status());
    expect(typeof moveOutcome.id).toBe('string');
    expect(String(moveOutcome.id).trim()).not.toBe('');
    if (moveResponse.status() === 202) {
      expect(typeof moveOutcome.requestId).toBe('string');
      await page.getByRole('link', { name: '查看作业状态' }).click();
      await expect(page.getByRole('heading', { name: /TENANT_MOVE|作业/ })).toBeVisible();
      await page.reload();
      await expect(page.getByText(String(moveOutcome.id), { exact: false })).toBeVisible();
    } else {
      expect(moveOutcome.id).toBe(tenantId);
      await page.reload();
      await expect(page.getByText(targetParentId, { exact: false })).toBeVisible();
    }
  });

  test('E04 manages a member and a narrowly scoped business grant, then reads them back', async ({ page }) => {
    const tenantId = fixture('MEMBER_TENANT_ID');
    const subjectId = fixture('MEMBER_SUBJECT_PREFIX');
    await openTenant(page, tenantId, '/members');
    await page.getByRole('button', { name: '新建' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('主体标识').fill(subjectId);
    const memberRequest = apiPath(page, 'POST', '/members');
    await dialog.getByRole('button', { name: '创建' }).click();
    expect((await memberRequest).postDataJSON()).toMatchObject({ subjectId });
    await expect(page.getByRole('row').filter({ hasText: subjectId })).toBeVisible();
    await openTenant(page, fixture('GRANT_TENANT_ID'), '/access-grants');
    await page.getByRole('button', { name: '新建' }).click();
    const grant = page.getByRole('dialog');
    await grant.getByLabel('主体标识').fill(fixture('GRANT_SUBJECT_ID'));
    await grant.getByLabel('目标租户').fill(fixture('GRANT_TARGET_ID'));
    await grant.getByLabel('资源').fill(fixture('GRANT_RESOURCE'));
    await grant.getByLabel('动作').fill(JSON.stringify([fixture('GRANT_ACTION')]));
    await expect(grant.getByLabel('包含后代')).not.toBeChecked();
    const grantRequest = apiPath(page, 'POST', '/access-grants');
    await grant.getByRole('button', { name: '创建' }).click();
    const grantPost = await grantRequest;
    expect(grantPost.postDataJSON()).toMatchObject({
      subjectId: fixture('GRANT_SUBJECT_ID'), targetTenantId: fixture('GRANT_TARGET_ID'),
      resource: fixture('GRANT_RESOURCE'), actions: [fixture('GRANT_ACTION')], includeDescendants: false,
    });
    const grantResponse = await grantPost.response();
    if (!grantResponse) throw new Error('Grant create response was not received');
    const grantBody = await grantResponse.json();
    expect(grantResponse.status(), JSON.stringify(grantBody)).toBe(201);
    await expect(page.getByRole('row').filter({ hasText: fixture('GRANT_SUBJECT_ID') })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('row').filter({ hasText: fixture('GRANT_SUBJECT_ID') })).toBeVisible();
  });

  test('E05 creates a CLEAR config override and checks its effective source after reload', async ({ page }) => {
    const tenantId = fixture('CONFIG_TENANT_ID');
    await openTenant(page, tenantId, '/configs');
    await page.getByRole('button', { name: '新建' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('类型').selectOption('VALUE');
    await dialog.getByLabel('父租户/父项').fill(fixture('CONFIG_GROUP_ID'));
    await dialog.getByLabel('名称').fill(fixture('CONFIG_NAME'));
    await dialog.getByLabel('命名空间').fill(fixture('CONFIG_NAMESPACE'));
    await dialog.getByLabel('配置键').fill(fixture('CONFIG_KEY'));
    await dialog.getByLabel('设置模式').selectOption('CLEAR');
    const configRequest = apiPath(page, 'POST', '/configs');
    await dialog.getByRole('button', { name: '创建' }).click();
    const request = await configRequest;
    expect(request.postDataJSON()).toMatchObject({ type: 'VALUE', mode: 'CLEAR', namespace: fixture('CONFIG_NAMESPACE'), key: fixture('CONFIG_KEY') });
    const response = await request.response();
    if (!response) throw new Error('Config create response was not received');
    const responseBody = await response.json();
    expect(response.status(), JSON.stringify({ status: response.status(), body: responseBody, request: request.postDataJSON() })).toBe(201);
    await page.reload();
    await expect(page.getByRole('cell', { name: 'CLEAR' })).toBeVisible();
    await openTenant(page, tenantId, '/effective-configs');
    await expect(page.getByText(fixture('CONFIG_KEY'), { exact: false })).toBeVisible();
  });

  test('E06 keeps datasource secrets out of rendered data and reads route and job state from the server', async ({ page }) => {
    const tenantId = fixture('ROUTE_TENANT_ID');
    const secretMarker = fixture('SECRET_CANARY');
    const routeResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname.endsWith(`/api/v1/tenants/${tenantId}/module-routes`);
    });
    await openTenant(page, tenantId, '/module-routes');
    await expect(page.getByRole('heading', { name: '模块路由' })).toBeVisible();
    const routePage = await routeResponse;
    const routeItems = (await routePage.json() as { items?: Record<string, unknown>[] }).items ?? [];
    if (routeItems.length > 0) {
      const rule = routeItems[0]!.matchedRule;
      await expect(page.getByRole('cell', { name: rule === undefined ? '未发布' : String(rule), exact: true }).first()).toBeVisible();
    }
    await page.reload();
    await expect(page.locator('body')).not.toContainText(secretMarker);
    await page.goto('/jobs/lookup');
    await page.getByLabel('作业ID').fill(fixture('FAILED_JOB_ID'));
    const jobRequest = apiPath(page, 'GET', `/jobs/${fixture('FAILED_JOB_ID')}`);
    await page.getByRole('button', { name: '查询作业' }).click();
    expect((await jobRequest).method()).toBe('GET');
    await expect(page.getByRole('heading', { name: /PROVISION|作业/ })).toBeVisible();
    await page.reload();
    await expect(page.getByText(fixture('FAILED_JOB_ID'), { exact: false })).toBeVisible();
  });

  test('E07 requests the purge preview, requires the tenant ID, and follows a durable result only when eligible', async ({ page }) => {
    const tenantId = fixture('PURGE_TENANT_ID');
    await openTenant(page, tenantId);
    page.once('dialog', dialog => dialog.accept());
    const previewRequest = apiPath(page, 'POST', '/purge-previews');
    await page.getByRole('button', { name: '申请清理预览' }).click();
    expect((await previewRequest).postDataJSON()).toMatchObject({ expectedVersion: expect.any(Number) });
    const modal = page.getByRole('dialog', { name: '二次确认不可逆清理' });
    await modal.getByLabel(new RegExp(tenantId)).fill(tenantId);
    const submit = modal.getByRole('button', { name: '提交清理作业' });
    if (await submit.isEnabled()) {
      const purgeRequest = apiPath(page, 'POST', '/purge-jobs');
      await submit.click();
      const request = await purgeRequest;
      expect(request.postDataJSON()).toMatchObject({ confirmTenantId: tenantId, confirmationId: expect.any(String) });
      expect(request.headers()['idempotency-key']).toBeTruthy();
      const purgeResponse = await request.response();
      if (!purgeResponse) throw new Error('Purge response was not received');
      const purgeJob = await purgeResponse.json() as { id?: unknown };
      expect(typeof purgeJob.id).toBe('string');
      expect(String(purgeJob.id).trim()).not.toBe('');
      await page.getByRole('link', { name: '查看作业状态' }).click();
      await page.reload();
      await expect(page.getByText(String(purgeJob.id), { exact: false })).toBeVisible();
    } else {
      await expect(modal.getByText(/最早可执行/)).toBeVisible();
      await expect(submit).toBeDisabled();
      await modal.getByRole('button', { name: '取消' }).click();
    }
  });

  test('E08 filters authorized audit rows and refreshes after a stale metadata write is rejected', async ({ page }) => {
    const tenantId = fixture('AUDIT_TENANT_ID');
    await openTenant(page, tenantId, '/audit');
    await page.getByLabel('动作').fill(fixture('AUDIT_ACTION'));
    const auditRequest = apiPath(page, 'GET', '/audit');
    await page.getByRole('button', { name: '筛选记录' }).click();
    expect(new URL((await auditRequest).url()).searchParams.get('action')).toBe(fixture('AUDIT_ACTION'));
    await page.reload();
    await expect(page.getByText(fixture('AUDIT_ACTION'), { exact: false })).toBeVisible();

    await openTenant(page, tenantId);
    await page.getByRole('button', { name: '编辑资料' }).click();
    const staleForm = page.getByRole('dialog');
    const versionText = await page.getByText(/版本 \d+/).first().textContent();
    const version = Number(versionText?.match(/版本 (\d+)/)?.[1]);
    const freshPatch = await page.evaluate(async ({ tenantId, version }) => {
      const response = await fetch(`/api/v1/tenants/${encodeURIComponent(tenantId)}`, {
      method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: version, description: `concurrent-${crypto.randomUUID()}` }),
      });
      return { ok: response.ok, status: response.status, body: await response.text() };
    }, { tenantId, version });
    expect(freshPatch.status, JSON.stringify(freshPatch)).toBe(200);
    await staleForm.getByLabel('名称').fill(`stale-${randomUUID()}`);
    const staleRequest = apiPath(page, 'PATCH', `/tenants/${tenantId}`);
    await staleForm.getByRole('button', { name: '保存变更' }).click();
    const stalePost = await staleRequest;
    expect(stalePost.postDataJSON()).toMatchObject({ expectedVersion: version });
    const staleResponse = await stalePost.response();
    if (!staleResponse) throw new Error('Stale metadata response was not received');
    expect(staleResponse.status()).toBe(409);
    await expect(page.getByRole('alert').filter({ hasText: /数据已发生变化/ })).toBeVisible();
    await staleForm.getByRole('button', { name: '取消' }).click();
    await page.getByRole('button', { name: '重新读取' }).click();
    await expect(page.getByText(`concurrent-`, { exact: false })).toBeVisible();
  });

  test('responsive viewport has no page-level horizontal overflow and keeps primary navigation reachable @responsive', async ({ page }) => {
    await page.goto('/tenants');
    const sizes = await page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }));
    expect(sizes.document).toBeLessThanOrEqual(sizes.viewport);
    await expect(page.getByRole('link', { name: '租户目录' })).toBeVisible();
  });

  test('E09 confirms before discarding a dirty form during tenant scope switch', async ({ page }) => {
    const sourceTenantId = fixture('SCOPE_SWITCH_SOURCE_ID');
    const targetTenantId = fixture('SCOPE_SWITCH_TARGET_ID');
    const patches: string[] = [];
    page.on('request', request => { if (request.method() === 'PATCH') patches.push(request.url()); });
    await page.goto(`/tenants/${encodeURIComponent(sourceTenantId)}`);
    const scope = page.getByLabel('切换管理租户');
    await expect(scope).toHaveValue(sourceTenantId);
    await page.getByRole('button', { name: '编辑资料' }).click();
    const dialog = page.getByRole('dialog');
    await page.getByLabel('说明').fill(`discard-${randomUUID()}`);
    await dialog.getByLabel('搜索可管理租户').fill(targetTenantId);
    await dialog.getByRole('button', { name: '查找租户' }).click();
    await dialog.getByLabel('切换到租户').selectOption(targetTenantId);
    const confirmation = page.waitForEvent('dialog');
    const click = dialog.getByRole('button', { name: '切换并放弃草稿' }).click();
    const browserDialog = await confirmation;
    expect(browserDialog.message()).toMatch(/未保存/);
    await browserDialog.accept();
    await click;
    await expect(scope).toHaveValue(targetTenantId);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(patches).toEqual([]);
  });

  test('E09 keeps the dirty form and current scope when discard is canceled', async ({ page }) => {
    const sourceTenantId = fixture('SCOPE_SWITCH_SOURCE_ID');
    const targetTenantId = fixture('SCOPE_SWITCH_TARGET_ID');
    const patches: string[] = [];
    page.on('request', request => { if (request.method() === 'PATCH') patches.push(request.url()); });
    await page.goto(`/tenants/${encodeURIComponent(sourceTenantId)}`);
    const scope = page.getByLabel('切换管理租户');
    await expect(scope).toHaveValue(sourceTenantId);
    await page.getByRole('button', { name: '编辑资料' }).click();
    const dialog = page.getByRole('dialog');
    const draftDescription = `keep-${randomUUID()}`;
    await dialog.getByLabel('说明').fill(draftDescription);
    await dialog.getByLabel('搜索可管理租户').fill(targetTenantId);
    await dialog.getByRole('button', { name: '查找租户' }).click();
    await dialog.getByLabel('切换到租户').selectOption(targetTenantId);
    const confirmation = page.waitForEvent('dialog');
    const click = dialog.getByRole('button', { name: '切换并放弃草稿' }).click();
    const browserDialog = await confirmation;
    expect(browserDialog.message()).toMatch(/未保存/);
    await browserDialog.dismiss();
    await click;
    await expect(scope).toHaveValue(sourceTenantId);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('说明')).toHaveValue(draftDescription);
    expect(patches).toEqual([]);
  });

  test('E10 locks move confirmation focus and restores it after Escape', async ({ page }) => {
    await openTenant(page, fixture('E10_MOVE_TENANT_ID'));
    const trigger = page.getByRole('button', { name: '生成移动预览' });
    await page.getByLabel('移动到父租户').fill(fixture('E10_MOVE_TARGET_PARENT_ID'));
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: '确认租户移动' });
    await expect.poll(() => dialog.evaluate(node => node.contains(document.activeElement))).toBeTruthy();
    const background = page.locator('.tenant-layout');
    await expect(background).toHaveAttribute('aria-hidden', 'true');
    await expect.poll(() => background.evaluate(node => (node as HTMLElement).inert)).toBeTruthy();
    await page.keyboard.press('Shift+Tab');
    await expect.poll(() => dialog.evaluate(node => node.contains(document.activeElement))).toBeTruthy();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(background).not.toHaveAttribute('aria-hidden', 'true');
    await expect.poll(() => background.evaluate(node => (node as HTMLElement).inert)).toBeFalsy();
    await expect(trigger).toBeFocused();
  });

  test('E11 keeps the current section when changing tenant from its scoped selector', async ({ page }) => {
    const sourceTenantId = fixture('SCOPE_SWITCH_SOURCE_ID');
    const targetTenantId = fixture('SCOPE_SWITCH_TARGET_ID');
    const unauthorizedTenantId = fixture('SCOPE_SWITCH_UNAUTHORIZED_ID');
    const search = fixture('SCOPE_SWITCH_SEARCH');
    const profileStatus = await page.evaluate(async () => (await fetch('/_e2e/sign-in', {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'scope-switcher' }),
    })).status);
    expect(profileStatus).toBe(201);
    await openTenant(page, sourceTenantId, '/tree');
    const scope = page.getByLabel('切换管理租户');
    await page.getByLabel('搜索可管理租户').fill(search);
    const searched = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname.endsWith('/api/v1/tenants')
        && url.searchParams.get('search') === search;
    });
    await page.getByRole('button', { name: '查找租户' }).click();
    const response = await searched;
    expect(new URL(response.url()).searchParams.get('search')).toBe(search);
    expect(response.status()).toBe(200);
    const body = await response.json() as { items?: readonly { id: string }[] };
    const resultIds = body.items?.map(item => item.id) ?? [];
    expect(resultIds).toContain(sourceTenantId);
    expect(resultIds).toContain(targetTenantId);
    expect(resultIds).not.toContain(unauthorizedTenantId);
    expect([...resultIds].sort()).toEqual([sourceTenantId, targetTenantId].sort());
    await scope.selectOption(targetTenantId);
    await expect(scope).toHaveValue(targetTenantId);
    await expect(page).toHaveURL(new RegExp(`/tenants/${encodeURIComponent(targetTenantId)}/tree$`));
    await expect(page.getByRole('heading', { name: '租户树' })).toBeVisible();
  });

  test('T35 route scope guard withholds the previous tenant outlet until the host confirms the URL scope', async ({ page }) => {
    const sourceTenantId = fixture('SCOPE_SWITCH_SOURCE_ID');
    const targetTenantId = fixture('SCOPE_SWITCH_TARGET_ID');
    await openTenant(page, sourceTenantId, '/tree');
    const scope = page.getByLabel('切换管理租户');
    await expect(scope).toHaveValue(sourceTenantId);

    let releaseSession!: () => void;
    let sessionRequestBlocked = false;
    let finishSessionRequest!: () => void;
    const sessionGate = new Promise<void>(resolve => { releaseSession = resolve; });
    const sessionRequestFinished = new Promise<void>(resolve => { finishSessionRequest = resolve; });
    await page.route('**/_e2e/session', async route => {
      sessionRequestBlocked = true;
      await sessionGate;
      await route.continue();
      finishSessionRequest();
    });
    try {
      await page.goto(`/tenants/${encodeURIComponent(targetTenantId)}/tree`);
      await expect.poll(() => sessionRequestBlocked).toBe(true);
      await expect(page.getByText('正在验证宿主会话…')).toBeVisible();
      await expect(page.getByRole('heading', { name: '租户树' })).toHaveCount(0);
      releaseSession();
      await sessionRequestFinished;
      await expect(scope).toHaveValue(targetTenantId);
      await expect(page.getByRole('heading', { name: '租户树' })).toBeVisible();
    } finally {
      releaseSession();
    }

    await page.goto('/tenants');
    await expect(page.getByRole('heading', { name: '租户目录' })).toBeVisible();
  });

  test('E12 links form errors to the invalid field and moves keyboard focus there', async ({ page }) => {
    const writes: string[] = [];
    page.on('request', request => { if (request.method() !== 'POST') return; if (new URL(request.url()).pathname.endsWith('/api/v1/tenants')) writes.push(request.url()); });
    await page.goto('/tenants');
    await page.getByRole('button', { name: '新建' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '创建' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    const nameError = dialog.getByRole('link', { name: /名称/ });
    await nameError.click();
    await expect(dialog.getByLabel('名称')).toBeFocused();
    expect(writes).toEqual([]);
  });

  test('E13 loads isolation migration history through the canonical tenant-scoped GET operation', async ({ page }) => {
    const tenantId = fixture('ROUTE_TENANT_ID');
    await openTenant(page, tenantId, '/isolation-migrations');
    const request = await apiPath(page,'GET','/isolation-migrations');
    const response = await request.response();
    expect(response).not.toBeNull();
    expect(response!.status()).toBe(200);
    expect(new URL(request.url()).searchParams.get('limit')).toBe('20');
    const pageBody = await response!.json() as { items?: unknown; nextCursor?: unknown };
    expect(Array.isArray(pageBody.items)).toBe(true);
    expect(pageBody.nextCursor === null || typeof pageBody.nextCursor === 'string').toBe(true);
  });

  test('E14 stacks the tenant navigation at narrow mobile widths', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/tenants');
    const sidebar = page.locator('.tenant-sidebar');
    const navigation = page.locator('.nav-groups');
    await expect(sidebar).toBeVisible();
    expect(await sidebar.evaluate(element => getComputedStyle(element).flexDirection)).toBe('column');
    expect(await navigation.evaluate(element => getComputedStyle(element).display)).toBe('grid');
  });

  test('E15 blocks a config update while its JSON field is invalid', async ({ page }) => {
    const tenantId = fixture('CONFIG_TENANT_ID');
    const key = `json-${randomUUID()}`;
    const writes: string[] = [];
    page.on('request', request => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname.endsWith('/configs')) writes.push(request.url());
    });
    await openTenant(page, tenantId, '/configs');
    await page.getByRole('button', { name: '新建' }).click();
    const createDialog = page.getByRole('dialog');
    await createDialog.getByLabel('类型').selectOption('VALUE');
    await createDialog.getByLabel('父租户/父项').fill(fixture('CONFIG_GROUP_ID'));
    await createDialog.getByLabel('名称').fill(`E2E ${key}`);
    await createDialog.getByLabel('命名空间').fill(fixture('CONFIG_NAMESPACE'));
    await createDialog.getByLabel('配置键').fill(key);
    await createDialog.getByLabel('设置模式').selectOption('SET');
    await createDialog.getByLabel('配置值').fill('{"revision":1}');
    const createRequest = apiPath(page, 'POST', '/configs');
    await createDialog.getByRole('button', { name: '创建' }).click();
    const createResponse = await (await createRequest).response();
    const createBody = await createResponse?.text();
    expect(createResponse?.status(), createBody).toBe(201);

    const row = page.getByRole('row').filter({ hasText: key });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    const editDialog = page.getByRole('dialog');
    const json = editDialog.getByLabel('配置值');
    await json.fill('{"revision":2}');
    await json.fill('{"revision":');
    await expect(editDialog).toBeVisible();
    await expect(json).toHaveValue('{"revision":');
    await editDialog.getByRole('button', { name: '保存变更' }).click();
    await expect(editDialog.getByRole('alert')).toContainText('有必填项或字段格式不正确');
    expect(writes).toEqual([]);
  });
});
