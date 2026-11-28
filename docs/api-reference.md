# API reference

This page summarizes the HTTP contract shipped in the repository. The project is not published to npm, and the contract may change before a release. The generated OpenAPI document and runtime schemas in `@ts-foundation/tenant-contracts` are the source of truth.

## Request boundary

The host application authenticates the caller and supplies a fresh trusted identity context to the server adapter. A tenant ID, administrator flag, or permission in a request body is not proof of identity or authority. The SDK accepts an injected transport; it does not store credentials or choose an authentication scheme.

JSON objects are strict. Unknown fields are rejected. The dispatcher validates path, query, header, request-body, and successful-response shapes against the shared contract. Hosts remain responsible for TLS, credential handling, and their identity verifier.

## Updates and pagination

Operations that can be retried use `Idempotency-Key` where the OpenAPI operation declares it. Send the same key only when retrying the same logical request. Conditional updates use `If-Match` or an `expectedVersion` field as declared by that operation; a stale version returns a conflict and the caller should reload before trying again.

List operations return `items`, `nextCursor`, and `requestId`. Pass `nextCursor` unchanged to fetch the next page. Cursors are opaque and may be bound to a tenant, query, or data generation; do not construct or reuse them across a different query.

`GET /api/v1/tenants/{tenantId}/access-grants` is an administrative record list. It includes both `ACTIVE` and `REVOKED` grants; check each record's `state` instead of treating every listed grant as currently effective.

## Accepted jobs

A `202` response returns a `JobResult`. It means the server accepted durable work; it does not mean the work finished. Read the job resource to inspect its current state before reporting completion. States include `PENDING`, `RUNNING`, `BLOCKED_AUTH`, `CONFLICT`, `UNKNOWN`, `FAILED`, and `COMPLETED`. An `UNKNOWN` result requires reconciliation according to the operation's contract; it is not a signal to repeat an external side effect blindly.

### Reconciling an uncertain PostgreSQL database creation

For a `CREATE_NEW` workflow whose database creation is `UNKNOWN`, a host can call `PgProvisioningWorkflowService.reconcileCreateWithEvidence(actor, workflowId, workerId, evidenceRef)`. The service claims a current execution lease and checks the caller's current provisioning authority. The evidence reference must be an opaque identifier accepted by the Core contract; it cannot be a URL, SQL statement, credential, or evidence payload.

The host supplies evidence through `PgTenantDatabaseProviderOptions.resolveCreateEvidence`. Its result is bound to the pinned operation key, target identity, and database name. The PostgreSQL provider checks the stored operation marker and tests the runtime credential against the target before accepting a `CREATED` result. It accepts `NO_EFFECT` only when the operation matches and the target database is absent. Any mismatch or inconclusive result stays `UNKNOWN`.

The operation stores a digest of the evidence reference, not the reference or evidence body. It records one resource result with its audit and outbox entries in the same transaction. It does not create or drop a database, change credentials, run migrations, or advance the workflow; a later step requires a separate authorized worker call.

## Provisioning provider retries

After an uncertain `MIGRATE` result, the worker may call the provider again with the same `operationKey` and pinned `migrationPolicyId`. A provider must resume or return the durable result for that key; it must not start a duplicate migration. `VERIFY` retries are read-only. An uncertain `ADOPT` remains blocked without an automatic provider replay, while an uncertain `CREATE` uses provider lookup rather than another create call.

## Errors

Error responses use the strict `Error` shape:

```json
{
  "code": "ERROR_CODE",
  "message": "A safe description",
  "requestId": "request-reference",
  "retryable": false
}
```

The response does not include a stack trace, SQL, raw provider error, credential, secret reference, or arbitrary extra fields. Use `code`, HTTP status, `retryable`, and `requestId` to decide what to show and what to investigate. Client-visible messages should not be treated as authorization decisions.

## Secrets and resolved configuration

Configuration writes may provide a host-managed secret reference when the operation schema allows it. The server stores and resolves that reference through the host's secret boundary. Resolved configuration reports `secretConfigured`; it omits the secret value and reference. A secret setting still participates in inheritance and takes precedence according to the effective-configuration rules.

Deleting a VALUE configuration returns `{ "id": "...", "deleted": true, "requestId": "..." }` to confirm deletion without presenting the removed row as a persisted configuration node. Deleting a GROUP returns its deleted `ConfigNode`.

## Tenant moves and published routes

`POST /api/v1/tenants/{tenantId}/move-previews` returns the source, target parent, moved-subtree count, tree version, business-grant changes, effective configuration-source changes for each affected tenant, subtree administrator-scope expansion/contraction, plan hash, and expiry. Configuration impact contains source scope and secret-configuration status; it never contains setting values or secret references. The plan hash covers the impact snapshot. The server recalculates the plan before applying a move and rejects a stale preview. Impact calculation is bounded; if the complete result exceeds the configured limit, the request fails instead of returning a partial list.

A module route may include `matchedRule` (`EXACT`, `TENANT_DEFAULT`, or `MODULE_DEFAULT`) only when its binding version matches the route currently published to the data plane. The field is omitted when the route is unpublished or its binding version has changed. The current tenant-owned binding model resolves `EXACT` and `TENANT_DEFAULT`; `MODULE_DEFAULT` remains reserved until module ownership and its authorization contract are defined.

## Contract files

- [OpenAPI and API schemas](../packages/tenant-contracts/src/api-contract.ts)
- [SDK client](../packages/tenant-contracts/src/api-client.ts)
- [Quickstart](quickstart.md)
- [AI agent integration](ai-agent-integration.md)

Build the workspace to generate `packages/tenant-contracts/dist/openapi.json`. Do not use the generated document from an old checkout as the contract for newer source.
