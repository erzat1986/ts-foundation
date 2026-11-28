# NestJS + PostgreSQL Multi-Tenant SaaS Example

This TypeScript example shows how an existing NestJS application can add tenant-aware APIs and PostgreSQL-backed tenant data access with the packages in this repository.

It is a local integration sample for developers evaluating a tenant foundation. The packages are not published to npm, their APIs are not yet stable, and this sample is not a production deployment recipe.

## What it demonstrates

- A framework-independent tenant core connected to the NestJS adapter.
- A complete map for the 55 tenant API operations, assembled through public package entry points.
- PostgreSQL tenant hierarchy, memberships, administration, grants, configuration, routing, and workflow services.
- Per-request bearer-session verification and authorization of the selected tenant.
- Tenant-scoped business queries through `PgScopedDataService` and PostgreSQL row-level security (RLS).
- Bounded batch reads for order IDs and tenant-scoped file metadata reads.
- Configuration inheritance across child, parent, grandparent, and platform scopes, including `CLEAR` behavior.
- Background work that revalidates its credential and tenant scope each time it runs.

## Requirements

- Node.js 22
- Docker Compose
- PostgreSQL 17 for the local integration runner

## Verify the repository example integration

From the repository root:

```sh
npm ci
npm run test:ai-integration
```

The runner builds and packs the seven workspace packages, copies this example into a temporary directory, installs the package tarballs, and performs strict TypeScript checks. It starts an isolated PostgreSQL project, applies migrations from the installed PostgreSQL package, and runs the Nest HTTP and RLS integration scenarios. The runner removes only its randomly named Compose project and its volumes. A separate sentinel project checks that cleanup stays within that boundary.

The repository example integration passed for this change set using synthetic users and data. It does not connect to an external identity provider or a customer database, and it does not establish integration into a separate application.

## Host integration

The host owns credentials, tenant selection, and database credentials. Do not accept `tenantId`, administrator scope, or grants from an untrusted request body as identity claims. The example reads a bearer credential and `x-tenant-id`; `createExampleIdentity()` asks the runtime identity adapter and management policy to verify them on every request.

`createExampleApplication()` requires a grant-expansion approval policy and a data-pool factory. The sample policy must reject any move that expands grants unless the host has a real, read-only approval check for that exact plan hash. The data-pool factory must resolve only a source selected by an authorized, published route:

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

The business pool must use a least-privileged role. It must:

- Not own application tables, views, materialized views, or foreign tables.
- Have none of these privileges: `SUPERUSER`, `BYPASSRLS`, `CREATEDB`, `CREATEROLE`, `REPLICATION`, database `CREATE` or `TEMPORARY`, schema `CREATE`, or `TRUNCATE`.
- Not inherit those privileges through role membership or have `EXECUTE` on `SECURITY DEFINER` routines.
- Access only the business objects it needs. Any table it can access must have RLS enabled and forced.

`PgScopedDataService` checks these conditions before it runs a scoped transaction. PostgreSQL grants `CONNECT` and `TEMPORARY` on databases to `PUBLIC` by default, so remove the unused database privileges when preparing the business database:

```sql
REVOKE ALL PRIVILEGES ON DATABASE tenant_data FROM PUBLIC;
GRANT CONNECT ON DATABASE tenant_data TO example_runtime;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
```

Run these statements as the database owner or a superuser. See the [PostgreSQL privilege reference](https://www.postgresql.org/docs/17/ddl-priv.html) for the meaning and defaults of these grants. The sample table enables and forces RLS. Its queries intentionally omit a tenant predicate; `PgScopedDataService` establishes the authorized tenant scope inside the transaction. A host that filters only in application SQL does not implement this isolation boundary.

The example API listens on loopback. A real host must choose its own network binding, TLS, session delivery, secret storage, database credentials, migrations, and operational controls.

## Local seed and credentials

`seedExample(pool, prefix)` creates synthetic identity, tenant, membership, grant, session, and published route records for a local database in one PostgreSQL transaction. If any step fails, the transaction rolls back. It returns a short-lived bearer credential to its caller. Keep that value in a local secret store or a gitignored file with restrictive permissions; do not print it to logs or commit it. This helper is for the sample fixture, not account registration for an application.

The sample entry point reads these environment variables:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Tenant control-plane PostgreSQL connection |
| `TENANT_DATA_DATABASE_URL` | Restricted PostgreSQL role for the routed business database, separate from the control database |
| `EXAMPLE_DATA_SOURCE_ID` | The one data-source ID the local sample is allowed to open |
| `EXAMPLE_TENANT_ID` | Tenant selected by the host for the example process |
| `EXAMPLE_BEARER_TOKEN` | Short-lived credential supplied by the host |
| `PORT` | Loopback listener port; defaults to `3000` |

Before starting `src/main.ts`, apply the package migrations to the control database, create the sample route and grant, prepare the separate business database with the RLS-protected table, and grant the runtime role only the permissions it needs there. The integration runner performs those steps against its disposable PostgreSQL instance.

## Routes and background work

`TenantNestModule` serves the standard tenant API. The example adds these host-owned data routes:

- `GET /example/orders/:id`
- `GET /example/orders?limit=50&cursor=<last-id>`
- `GET /example/orders/export?limit=50&cursor=<last-id>`
- `GET /example/orders/batch?ids=id-1,id-2` (up to 100 IDs)
- `GET /example/files/:id`
- `GET /example/files?limit=50&cursor=<last-id>`
- `GET /example/files/export?limit=50&cursor=<last-id>`

List and export routes default to 50 rows and accept a `limit` from 1 to 100. Each response is `{ items, nextCursor }`; pass `nextCursor` as `cursor` to fetch the next page, and stop when it is `null`. Export routes return one page per request. The order routes require the `orders:read` grant; file routes require `files:read`. `PgScopedDataService` opens each read under the selected tenant's database scope. File routes return metadata only; they do not return storage keys or file contents. `runExampleJob()` obtains a new trusted context from the bearer credential and selected tenant before reading its requested page; do not persist a previously authorized `TenantContext` for later jobs.

The sample's purge and isolation-migration providers report `UNKNOWN`; they do not delete customer data or perform external migration effects. A host must connect real providers and reconciliation behavior before enabling those operations.

## Cleanup

The integration runner uses a random Docker Compose project name and runs `docker compose ... down --volumes` for that project only, including on failed test runs and process interruption. If you start the sample manually, stop only the Compose project you created for it. The runner does not manage long-lived databases.

## Scope

This example is one way to attach the packages to an existing NestJS application. It does not require adopting a full application template, and it does not claim compatibility with every identity provider, PostgreSQL topology, or customer-specific authorization model. Validate the exact workflows and deployment environment your application will use.
