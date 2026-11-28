# @ts-foundation/tenant-nestjs

NestJS HTTP adapter for the framework-neutral ts-foundation tenant Core.

**Release status:** Not published to npm yet. The API may change before a release.

## Requirements

Node.js >=22. The host application supplies the NestJS runtime and its identity verifier.

## What it provides

NestJS module, controller, identity guard, exception mapping, and operation executor exports. The adapter connects HTTP requests to host-provided handlers. The host authenticates callers and supplies fresh trusted identity context; the package does not define login or store credentials.

## Documentation

- [Quickstart](https://github.com/erzat1986/ts-foundation/blob/main/docs/quickstart.md)
- [API reference](https://github.com/erzat1986/ts-foundation/blob/main/docs/api-reference.md)
- [AI agent integration guide](https://github.com/erzat1986/ts-foundation/blob/main/docs/ai-agent-integration.md)
- [Report an issue](https://github.com/erzat1986/ts-foundation/issues)

## License

[MIT License](https://github.com/erzat1986/ts-foundation/blob/main/LICENSE).
