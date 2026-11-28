# @ts-foundation/tenant-contracts

Framework-neutral TypeScript contracts for tenant APIs: runtime schemas, operation definitions, OpenAPI output, and an API client.

**Release status:** Not published to npm yet. The API may change before a release.

## Requirements

Node.js >=22.

## What it provides

- Shared request and response schemas for the tenant HTTP API.
- OpenAPI documents generated from the same contract definitions.
- A TypeScript client that uses a host-provided transport.

The host application remains responsible for authentication, tenant selection, and supplying the transport used by the client.

## Documentation

- [API reference](https://github.com/erzat1986/ts-foundation/blob/main/docs/api-reference.md)
- [Quickstart](https://github.com/erzat1986/ts-foundation/blob/main/docs/quickstart.md)
- [AI agent integration guide](https://github.com/erzat1986/ts-foundation/blob/main/docs/ai-agent-integration.md)
- [Report an issue](https://github.com/erzat1986/ts-foundation/issues)

## License

[MIT License](https://github.com/erzat1986/ts-foundation/blob/main/LICENSE).
