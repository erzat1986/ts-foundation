# @ts-foundation/tenant-fastify

Fastify HTTP adapter for the framework-neutral ts-foundation tenant Core.

**Release status:** Not published to npm yet. The API may change before a release.

## Requirements

Node.js >=22. The host application supplies Fastify and an identity verifier.

## What it provides

A Fastify plugin and executor that route tenant API operations to host-provided handlers. The host authenticates callers and supplies fresh trusted identity context. The adapter does not choose an authentication scheme or store credentials.

## Documentation

- [API reference](https://github.com/erzat1986/ts-foundation/blob/main/docs/api-reference.md)
- [Quickstart](https://github.com/erzat1986/ts-foundation/blob/main/docs/quickstart.md)
- [AI agent integration guide](https://github.com/erzat1986/ts-foundation/blob/main/docs/ai-agent-integration.md)
- [Report an issue](https://github.com/erzat1986/ts-foundation/issues)

## License

[MIT License](https://github.com/erzat1986/ts-foundation/blob/main/LICENSE).
