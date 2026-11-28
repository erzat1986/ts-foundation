# ts-foundation documentation

ts-foundation is a TypeScript tenant foundation for SaaS and AI-native applications. The current repository contains framework-independent tenant rules, PostgreSQL persistence, HTTP adapters, an SDK contract, and a React management interface. The source and workflows are still under review; the project does not claim a stable API or production readiness.

## Start here

- [Quickstart from source](quickstart.md): build the workspace and mount the React management UI in a host application.
- [API reference](api-reference.md): request validation, versions, pagination, jobs, errors, secrets, and current contract limits.
- [AI coding agent guide](ai-agent-integration.md): give an agent the right project context and keep authentication and authorization decisions in the host.
- [Browser acceptance prerequisites](../tests/e2e/README.md): configure a real isolated host and disposable data for Playwright.
- [Code graph hooks](contributing/code-graph.md): install local GitNexus hooks and refresh the repository index.

## Workspace packages

| Package | Purpose |
| --- | --- |
| `@ts-foundation/tenant-core` | Framework-independent tenant rules and application services |
| `@ts-foundation/tenant-contracts` | HTTP-neutral request/response schemas, OpenAPI, and SDK client |
| `@ts-foundation/tenant-postgres` | PostgreSQL migrations and persistence adapters |
| `@ts-foundation/tenant-runtime-node` | Node.js trusted context and worker integrations |
| `@ts-foundation/tenant-nestjs` / `@ts-foundation/tenant-fastify` | Optional HTTP host adapters |
| `@ts-foundation/tenant-react` | React administration UI for an existing host and router |

The workspace packages are not published to npm. Use a source checkout and review the status notes in the [English README](../README.md) or [简体中文 README](../README.zh-CN.md) before planning an integration.

## Project boundaries

The host application supplies authentication, trusted identity context, runtime authorization policy, and secret storage. Tenant UI fields and request parameters are not authorization evidence. A `202` response means a durable job was accepted; read its job record before treating the operation as complete.
