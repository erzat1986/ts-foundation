# @ts-foundation/tenant-core

Framework-independent tenant rules and application services for applications that need tenant-aware operations.

**Release status:** Not published to npm yet. The API may change before a release.

## Requirements

Node.js >=22.

## What it provides

Core models, policies, application services, and ports for tenant lifecycle, hierarchy, membership, administration, configuration, provisioning, and related tenant operations. It does not depend on a web framework or provide a database implementation; hosts connect the ports to their adapters.

The host authenticates callers and creates trusted identity context. Core services use their configured policies and ports for tenant-operation authorization. Protect the one-time bootstrap entry point separately at the host: `BootstrapService.bootstrapOnce` verifies the identity, enforces the one-time bootstrap claim, and grants the first owner.

## Documentation

- [API reference](https://github.com/erzat1986/ts-foundation/blob/main/docs/api-reference.md)
- [Quickstart](https://github.com/erzat1986/ts-foundation/blob/main/docs/quickstart.md)
- [AI agent integration guide](https://github.com/erzat1986/ts-foundation/blob/main/docs/ai-agent-integration.md)
- [Report an issue](https://github.com/erzat1986/ts-foundation/issues)

## License

[MIT License](https://github.com/erzat1986/ts-foundation/blob/main/LICENSE).
