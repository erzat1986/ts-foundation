# ts-foundation

[English](README.md) · [文档索引](docs/index.md) · [API reference](docs/api-reference.md) · [快速开始](docs/quickstart.md) · [AI 编码代理接入指南](docs/ai-agent-integration.md)

**面向多租户 SaaS 和 AI 原生应用的 TypeScript 公共底座。** 已有 Node.js 应用可以接入租户层级、成员、授权、配置和数据源路由等公共能力。

租户规则由独立于 Web 框架的包承载；PostgreSQL 和 HTTP 框架适配器分别提供。项目仍在开发中，尚未发布 npm 包，正式发布前包接口和 API 可能调整。

## 当前源码包含

- 父子租户管理、树迁移与生命周期工作流。
- 分别管理租户成员、管理员范围和业务授权。
- 支持 `SET`、`CLEAR`、`UNSET` 的配置继承。
- 按租户、模块和别名管理数据源绑定。
- 持久化开通、迁移、清理、审计和后台作业流程。
- 与 HTTP 框架无关的 API 合同和 SDK transport 接口。

这些是源码层面的能力描述。接入应用前，请按目标环境运行项目门禁并验证所需工作流。

## 包的职责

| 包 | 职责 |
| --- | --- |
| `@ts-foundation/tenant-core` | 租户规则、模型和框架无关的应用服务 |
| `@ts-foundation/tenant-contracts` | HTTP-neutral schema、OpenAPI 合同和 SDK 客户端 |
| `@ts-foundation/tenant-postgres` | PostgreSQL 仓储、迁移和持久化服务 |
| `@ts-foundation/tenant-runtime-node` | 可信租户上下文和 Node.js worker 支持 |
| `@ts-foundation/tenant-nestjs` | NestJS 宿主适配器 |
| `@ts-foundation/tenant-fastify` | Fastify 宿主适配器 |
| `@ts-foundation/tenant-react` | 可挂载到现有路由器的 React 管理界面 |

这些包目前位于本仓库，尚不能从 npm 安装。

NestJS 适配器可按需提供一次性平台初始化服务。宿主负责验证初始化身份，并自行定义和保护调用入口；该初始化能力不属于标准 55 个 HTTP 操作，也不附带默认路由或凭据。

## 参与开发

本地 GitNexus 安装与提交/推送前的图谱刷新方式见[代码图谱说明](docs/contributing/code-graph.md)。

## NestJS + PostgreSQL 示例

[NestJS + PostgreSQL 多租户示例](examples/nest-postgres/README.zh-CN.md)面向需要把 TypeScript 租户底座接入现有应用的开发者，说明租户 API 组合、请求身份校验、PostgreSQL 行级安全、配置继承和后台任务重新授权。除仓库示例外，我们还用公开模板和本地生成的包 tarball 搭建了一个空白宿主，通过严格 NodeNext 类型检查及真实 HTTP 验收，覆盖租户授权、相同 ID 的行级隔离、配置继承与 CLEAR、后台任务凭据新鲜度。这只证明文档所述的模板接入路径，不代表任意应用都已兼容。相关 npm 包尚未发布。

英文文档：[NestJS + PostgreSQL Multi-Tenant SaaS Example](examples/nest-postgres/README.md)。

## 从源码构建

使用 Node.js 22，在仓库目录执行：

```sh
npm ci
npm run build
```

构建会在 contracts 包的构建目录生成 OpenAPI JSON。运行 `npm run gate:foundation` 可执行工作区检查；PostgreSQL 测试需要 Docker Compose。`npm run test:e2e` 会启动一次性的 Nest 与 PostgreSQL 示例宿主、创建合成数据并运行浏览器验收。连接已有测试宿主时使用 `npm run test:e2e:external`。详细说明见[浏览器测试文档](tests/e2e/README.md)。

## 项目状态

2026-11-28，`npm run gate`通过，其中包括一次性 Nest/PostgreSQL 示例宿主和 19 项浏览器检查。另一个基于公开模板和本地生成包 tarball 的空白 NestJS + PostgreSQL 宿主，也通过了严格 NodeNext 类型检查及真实 HTTP 验收，覆盖租户授权、相同 ID 的行级隔离、配置继承与 CLEAR、后台任务凭据新鲜度。该结果只覆盖文档所述的模板接入路径，不代表任意应用都已兼容。自动化代码审查已完成，当前代码差异仍在进行最终人工复核。

| 发布状态 | 说明 |
| --- | --- |
| 源码 | 工作区包和示例位于本仓库；接入前应验证计划使用的工作流。 |
| npm 发布 | 尚未发布，目前不能通过 npm 安装这些包。 |
| 稳定 API | 尚未声明；首次发布前接口可能调整。 |
| 生产就绪 | 不作此声明。 |

[MIT 许可证](LICENSE)
