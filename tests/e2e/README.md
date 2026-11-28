# 浏览器验收

`npm run test:e2e` 会启动一次性的示例宿主和 PostgreSQL，自动创建合成数据，再用 Chromium 执行浏览器验收。API 请求经过真实 Nest handler、租户授权和 PostgreSQL；测试不会拦截业务 API，也不需要手工填写租户 ID、账号或 cookie。

测试只操作本次运行创建的数据。结束时运行器关闭宿主并删除本次 PostgreSQL 容器和数据卷。不要把真实客户数据或生产密钥放进测试夹具。

## 接入已有测试宿主

需要复用外部测试宿主时，使用 `npm run test:e2e:external`。设置 `TENANT_E2E_BASE_URL`、`TENANT_E2E_STORAGE_STATE` 和 `TENANT_E2E_SEED_MANIFEST`，并按 manifest 提供全部 `TENANT_E2E_*` fixture。storage state 与 seed manifest 应存放在仓库外；storage state 含有登录凭据，必须限制本机访问。

`SECRET_CANARY` 是页面泄露检查使用的普通测试标记，不是密钥。E03 和 E07 创建的作业 ID 来自当次 API 响应，不需要预先配置。

## 覆盖范围

桌面视口运行 E01–E12；移动视口运行响应式溢出检查。Playwright 仅在失败时保留截图和 trace。该结果验证仓库示例宿主的集成，不代表其他应用的身份系统或部署环境已验收。
