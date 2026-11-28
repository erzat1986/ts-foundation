# ts-foundation

**A TypeScript foundation for multi-tenant SaaS and AI-native applications.** Add tenant hierarchy, membership, authorization, configuration, and data-source routing to an existing Node.js application.

[简体中文](README.zh-CN.md) · [Documentation index](docs/index.md) · [API reference](docs/api-reference.md) · [Quickstart](docs/quickstart.md) · [AI agent guide](docs/ai-agent-integration.md)

The tenant module is designed to fit into an existing application. Tenant rules live in framework-independent packages; PostgreSQL and HTTP framework adapters are separate. The project is under active development. It is not yet published to npm, and the packages and API may change before a release.

## What the source contains

- Parent and child tenant management, including tree moves and lifecycle workflows.
- Separate tenant membership, administrator scope, and business access grants.
- Configuration inheritance with explicit `SET`, `CLEAR`, and `UNSET` behavior.
- Tenant, module, and alias-based data-source bindings.
- Durable provisioning, migration, purge, audit, and background-job workflows.
- HTTP-neutral API contracts and an SDK transport interface.

These are source-level capabilities. Run the project gates against your target environment before relying on a workflow in an application.

## Package boundaries

| Package | Responsibility |
| --- | --- |
| `@ts-foundation/tenant-core` | Tenant rules, models, and framework-independent application services |
| `@ts-foundation/tenant-contracts` | HTTP-neutral schemas, OpenAPI contract, and SDK client |
| `@ts-foundation/tenant-postgres` | PostgreSQL repositories, migrations, and persistence services |
| `@ts-foundation/tenant-runtime-node` | Trusted tenant context and Node.js worker support |
| `@ts-foundation/tenant-nestjs` | NestJS host adapter |
| `@ts-foundation/tenant-fastify` | Fastify host adapter |
| `@ts-foundation/tenant-react` | React management interface that can mount in an existing router |

The package directories are in this repository. Installable npm releases are not available yet.

The NestJS adapter can optionally expose a one-time platform bootstrap service. The host verifies the caller and protects the route or command; the package provides no default route or credentials. Bootstrap is outside the standard 55-operation HTTP contract.

## Build from source

Use Node.js 22 from a checkout:

```sh
npm ci
npm run build
```

The build writes the OpenAPI JSON into the contracts package output. Run `npm run gate:foundation` for the workspace checks; the PostgreSQL suite uses Docker Compose. `npm run test:e2e` starts a disposable Nest and PostgreSQL example host, seeds synthetic data, and runs the browser suite. Use `npm run test:e2e:external` to target an existing test host. See [browser test instructions](tests/e2e/README.md).

## Intended for

Teams building a multi-tenant SaaS product, AI-native application, or internal platform who want to spend less time implementing shared tenant infrastructure. You can integrate the module into an existing Node.js service; a complete application template is a later option.

## Contributing

See the [code graph hook guide](docs/contributing/code-graph.md) for the local GitNexus setup used to keep indexes aligned after commits and before pushes.

## NestJS and PostgreSQL example

The [NestJS + PostgreSQL multi-tenant SaaS example](examples/nest-postgres/README.md) is an integration guide for existing TypeScript applications. It covers tenant API composition, request identity, PostgreSQL row-level security, configuration inheritance, and fresh authorization for background jobs. Alongside the repository example, a blank host built from the public template and locally generated package tarballs passed strict NodeNext type-checking and HTTP checks for tenant authorization, same-ID row isolation, configuration inheritance and CLEAR, and fresh background-job credentials. This verifies the documented template path; it does not establish compatibility with arbitrary applications. The packages remain unpublished.

The Chinese guide is available at [NestJS + PostgreSQL 多租户示例](examples/nest-postgres/README.zh-CN.md).

## Status

On 2026-11-28, `npm run gate` passed, including the local Nest/PostgreSQL example host and 19 browser checks. A separate blank NestJS + PostgreSQL host, built from the public template and locally generated package tarballs, also passed strict NodeNext type-checking and HTTP checks for tenant authorization, same-ID row isolation, configuration inheritance and CLEAR, and background-job credential freshness. This evidence covers the documented template path, not arbitrary applications. Automated code review has completed; final manual review of the current diff is in progress.

| Release state | Details |
| --- | --- |
| Source available | Workspace packages and examples are in this repository; verify the workflows you plan to use. |
| npm release | Not published. Do not use an npm install command for these packages yet. |
| Stable API | Not declared. Package interfaces may change before the first release. |
| Production readiness | Not claimed. |

[MIT License](LICENSE)
