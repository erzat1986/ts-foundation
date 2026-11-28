# @ts-foundation/tenant-runtime-node

Node.js helpers for trusted tenant context and tenant-aware background workers.

**Release status:** Not published to npm yet. The API may change before a release.

## Requirements

Node.js >=22.

## What it provides

Utilities for carrying a trusted request context and running tenant provisioning or maintenance worker steps. The host still authenticates each caller and decides how fresh identity context is supplied to a worker; this package does not create host credentials.

## Documentation

- [AI agent integration guide](https://github.com/erzat1986/ts-foundation/blob/main/docs/ai-agent-integration.md)
- [API reference](https://github.com/erzat1986/ts-foundation/blob/main/docs/api-reference.md)
- [Quickstart](https://github.com/erzat1986/ts-foundation/blob/main/docs/quickstart.md)
- [Report an issue](https://github.com/erzat1986/ts-foundation/issues)

## License

[MIT License](https://github.com/erzat1986/ts-foundation/blob/main/LICENSE).
