# Working with an AI coding agent

ts-foundation is intended to save application teams from rebuilding common tenant infrastructure. An AI coding agent can help connect the packages to an existing application, but it still needs the application's identity, data, and authorization rules from the developer.

## Give the agent the public project context

Start the coding session with these repository files:

- `README.md` for project status and package boundaries.
- `docs/quickstart.md` for the React host interface.
- `packages/tenant-contracts/src/api-contract.ts` for the request and response contract.
- The package source and tests closest to the requested capability.

Ask the agent to state which existing application routes, authentication mechanism, tenant IDs, database, and deployment constraints it has confirmed. Have it mark anything it cannot inspect as an open question.

## Keep the host's security decisions in the host

Before asking for code, tell the agent how the application verifies its user and selects an active tenant. The host must create trusted identity context for each request. Do not let the browser, a query parameter, or an editable form field assert administrator status or grant access.

Keep these boundaries explicit:

- Tenant rules belong in the framework-independent core.
- Persistence belongs in the selected storage adapter.
- Authentication and trusted identity come from the host.
- Authorization is checked by the server for each operation.
- Secret values stay in the host's secret manager; the tenant module receives an opaque reference where the API allows one.
- A `202` response means a job was accepted. Read the job status before treating the operation as complete.

For first-time platform setup, the Nest adapter can optionally export `TenantNestBootstrapService`. The host supplies a separate identity verifier and defines the route or command that calls it; bootstrap is not part of the canonical 55-operation HTTP contract, and the package provides no default route or credentials.

## A prompt to adapt

```text
Integrate the ts-foundation tenant module into this application. First inspect the public README, API contract, and the nearest package tests. Do not invent identity, tenant, database, or authorization behavior. Summarize the current app boundary and list any missing decisions. Then propose one small implementation slice with the files, request fields, persistence effects, failure cases, and verification commands. Keep tenant rules independent of the web framework and use the host's existing authentication and secret manager.
```

The prompt is a starting point. Replace its instructions with the application's actual policies before implementation.

## Review the result

Ask the agent to show the exact files and commands it changed or ran. Check persisted backend state after the browser flow, including conflict and denied-access cases. A successful build alone does not prove tenant isolation or authorization. Do not provide production credentials to a coding agent; use disposable accounts and isolated data for integration work.

This guide describes a workflow for AI-assisted development. It does not claim that every coding agent can complete an integration without review.
