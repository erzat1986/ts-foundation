# NestJS + PostgreSQL 多租户 SaaS 示例

这个 TypeScript 示例展示如何在现有 NestJS 应用中接入本仓库的租户 API 和 PostgreSQL 租户数据访问能力。

它用于本地评估公共租户底座。相关包尚未发布到 npm，接口还未稳定；本示例也不是生产部署方案。

## 示例覆盖

- 将与 Web 框架无关的租户 Core 接入 NestJS 适配器。
- 通过公开包入口组装完整的 55 个租户 API operation。
- 使用 PostgreSQL 实现租户层级、成员、管理员、授权、配置、路由和工作流。
- 每个请求都重新验证 bearer session，并检查请求选择的租户。
- 通过 `PgScopedDataService` 和 PostgreSQL 行级安全（RLS）访问业务数据。
- 验证子租户、父租户、祖父租户和平台级配置继承，以及 `CLEAR` 行为。
- 后台任务每次执行时重新验证凭据和租户范围。

## 环境要求

- Node.js 22
- Docker Compose
- 本地集成运行器使用 PostgreSQL 17

## 验证仓库示例集成

在仓库根目录执行：

```sh
npm ci
npm run test:ai-integration
```

运行器会构建并打包 7 个工作区包，把示例复制到临时目录，只用包 tarball 安装依赖，再进行严格 TypeScript 检查。随后它启动隔离的 PostgreSQL 项目，使用已安装的 PostgreSQL 包中的迁移，并运行 Nest HTTP 与 RLS 集成场景。清理只针对随机命名的 Compose 项目及其卷；另一个 sentinel 项目用于检查清理边界。

仓库示例集成已通过本次变更的验证，只使用合成身份和数据，不连接外部身份提供商或客户数据库；这不代表已经在另一个独立应用中完成接入验收。

## 接入宿主应用

凭据、租户选择和数据库凭据由宿主负责。不要把不可信请求中的 `tenantId`、管理员范围或授权信息当成身份凭据。示例从 bearer credential 和 `x-tenant-id` 读取输入，再由 `createExampleIdentity()` 在每个请求中调用运行时身份适配器和管理策略验证。

`createExampleApplication()` 必须传入授权扩张审批策略和业务数据库连接池工厂。除非宿主能针对指定 plan hash 提供真实、只读的审批校验，否则授权扩张策略必须拒绝租户移动。连接池工厂只能打开授权且已发布路由选中的数据源：

```ts
const application = await createExampleApplication(controlPool, {
  identityVerifier: hostIdentityVerifier,
  grantExpansionApproval: hostGrantExpansionPolicy,
  createBusinessPool(route) {
    if (route.sourceId !== configuredExampleSourceId) {
      throw new Error('UNEXPECTED_DATA_SOURCE');
    }
    return new Pool({ connectionString: tenantDataDatabaseUrl });
  },
});

const url = await application.listen(3000, '127.0.0.1');
```

业务连接池应使用权限受限的角色，并满足以下要求：

- 不拥有应用表、视图、物化视图或外部表。
- 不具有 `SUPERUSER`、`BYPASSRLS`、`CREATEDB`、`CREATEROLE`、`REPLICATION`、数据库 `CREATE` 或 `TEMPORARY`、schema `CREATE`、`TRUNCATE` 权限。
- 不通过角色成员关系继承上述权限，也没有执行 `SECURITY DEFINER` 函数的权限。
- 只访问业务所需对象；可访问的表必须启用并强制执行 RLS。

`PgScopedDataService` 会在运行 scoped transaction 前检查这些条件。PostgreSQL 默认向 `PUBLIC` 授予数据库 `CONNECT` 和 `TEMPORARY` 权限；准备业务库时应撤销不需要的权限：

```sql
REVOKE ALL PRIVILEGES ON DATABASE tenant_data FROM PUBLIC;
GRANT CONNECT ON DATABASE tenant_data TO example_runtime;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
```

请由数据库 owner 或 superuser 执行这些语句。[PostgreSQL 权限文档](https://www.postgresql.org/docs/17/ddl-priv.html) 说明了这些权限的作用和默认值。示例业务表启用并强制执行 RLS。查询 SQL 故意不加租户条件；`PgScopedDataService` 会在事务中设置经过授权的租户范围。只靠应用层 SQL 过滤不构成这项隔离边界。

示例监听地址限定为 loopback。真实宿主还要自行配置网络绑定、TLS、session 传递、密钥存储、数据库凭据、迁移及运维控制。

## 本地 seed 与凭据

`seedExample(pool, prefix)` 会在一个 PostgreSQL 事务中写入本地示例所需的合成身份、租户、成员、授权、session 和路由；任何步骤失败都会回滚。成功时，它向调用方返回短期 bearer credential。请将凭据保存在本地密钥管理器或权限受限且被 Git 忽略的文件中，不要写入日志或提交到仓库。该 helper 只服务于示例夹具，不是应用的用户注册接口。

示例入口会读取以下环境变量：

| 变量 | 用途 |
| --- | --- |
| `DATABASE_URL` | 租户控制面 PostgreSQL 连接 |
| `TENANT_DATA_DATABASE_URL` | 路由业务库的受限 PostgreSQL 角色连接；业务库与控制库分开 |
| `EXAMPLE_DATA_SOURCE_ID` | 本地示例允许打开的唯一数据源 ID |
| `EXAMPLE_TENANT_ID` | 宿主为示例进程选择的租户 |
| `EXAMPLE_BEARER_TOKEN` | 宿主提供的短期凭据 |
| `PORT` | loopback 监听端口，默认 `3000` |

启动 `src/main.ts` 前，先在控制库应用包迁移并创建示例路由和授权；再准备独立业务库、创建启用了 RLS 的业务表，并只给运行时角色授予必要权限。集成运行器会在一次性 PostgreSQL 实例中完成这些步骤。

## 路由和后台任务

`TenantNestModule` 提供标准租户 API。示例另提供三个宿主业务路由：

- `GET /example/orders/:id`
- `GET /example/orders?limit=50&cursor=<last-id>`
- `GET /example/orders/export?limit=50&cursor=<last-id>`
- `GET /example/orders/batch?ids=id-1,id-2`（最多 100 个 ID）
- `GET /example/files/:id`
- `GET /example/files?limit=50&cursor=<last-id>`
- `GET /example/files/export?limit=50&cursor=<last-id>`

列表和导出路由默认每页 50 条，`limit` 可设为 1 到 100。响应格式为 `{ items, nextCursor }`；把 `nextCursor` 作为下一次请求的 `cursor`，直到它为 `null`。导出路由每次也只返回一页。订单路由需要 `orders:read` 授权，文件路由需要 `files:read` 授权；读取通过 `PgScopedDataService` 在所选租户的数据范围内执行。文件路由只返回元数据，不返回存储键或文件内容。`runExampleJob()` 每次都会根据 bearer credential 和租户选择重新取得可信上下文，并只读取请求的那一页；不要把之前已授权的 `TenantContext` 留给后续任务使用。

示例中的租户清理和隔离迁移 provider 返回 `UNKNOWN`，不会删除客户数据或执行外部迁移。宿主在开放这些操作前，必须接入真实 provider 和对账流程。

## 清理

集成运行器使用随机 Docker Compose 项目名，只对该项目执行 `down --volumes`，并在测试失败或收到 SIGINT/SIGTERM 时清理。手动启动示例时，只停止自己创建的 Compose 项目。运行器不会管理长期使用的数据库。

## 适用范围

这个示例演示如何把包接入现有 NestJS 应用，不要求采用完整应用模板。它不保证兼容所有身份提供商、PostgreSQL 拓扑或客户自定义授权模型；请按目标应用实际使用的工作流和环境验证。
