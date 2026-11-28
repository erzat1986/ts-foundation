# @ts-foundation/tenant-postgres

PostgreSQL persistence and workflow adapters for ts-foundation tenant modules.

**Release status:** Not published to npm yet. The API may change before a release.

## Requirements

Node.js >=22 and a PostgreSQL database managed by the host application.

## What it provides

PostgreSQL repositories, transaction support, migrations, and provider services used by the tenant Core. The repository integration example applies control-plane migrations in filename order to the control-plane database, then applies data-plane migrations separately to the tenant business database. This package does not provision the database server or choose the host application's credentials.

## Documentation

- [API reference and workflow boundaries](https://github.com/erzat1986/ts-foundation/blob/main/docs/api-reference.md)
- [NestJS and PostgreSQL integration example](https://github.com/erzat1986/ts-foundation/blob/main/examples/nest-postgres/README.md)
- [Quickstart](https://github.com/erzat1986/ts-foundation/blob/main/docs/quickstart.md)
- [AI agent integration guide](https://github.com/erzat1986/ts-foundation/blob/main/docs/ai-agent-integration.md)
- [Report an issue](https://github.com/erzat1986/ts-foundation/issues)

## License

[MIT License](https://github.com/erzat1986/ts-foundation/blob/main/LICENSE).
