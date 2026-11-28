# Quickstart from source

The packages are not published to npm yet. This guide builds the repository and shows the host boundary used by the React management package.

## Build the workspace

Use Node.js 22 from the repository root:

```sh
npm ci
npm run build
```

The source includes a NestJS and React example under `examples/nest-react/web`. The web example expects its host application to provide identity and tenant-selection behavior. Without that adapter, it displays an integration-required screen.

## Mount the management UI

The host owns the identity session, login, logout, and tenant switching. The UI receives those operations through `TenantAdminHost`; it does not collect a password or store an access token.

```tsx
import { TenantApiClient } from '@ts-foundation/tenant-contracts';
import {
  createSameOriginTenantTransport,
  TenantAdminApp,
  type TenantAdminHost,
} from '@ts-foundation/tenant-react';
import '@ts-foundation/tenant-react/styles.css';

const client = new TenantApiClient(createSameOriginTenantTransport());

export function TenantConsole({ host }: { host: TenantAdminHost }) {
  return <TenantAdminApp client={client} host={host} />;
}
```

This snippet shows the package boundary. The host must implement `getSession`, `signIn`, `signOut`, and `selectTenant`, and must issue a fresh trusted identity context for API requests. A UI selection or request field is not authorization evidence.

## Next steps

Read the [AI agent integration guide](ai-agent-integration.md), inspect the API schema in `packages/tenant-contracts/src/api-contract.ts`, and adapt the host authentication and persistence layers to the application's policies. Use the OpenAPI JSON generated in `packages/tenant-contracts/dist/` after building the workspace.

The repository is still under development. Build the target packages and run the relevant project gates before using this outline in an application.
