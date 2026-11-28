import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withComposeProject } from './compose-lifecycle.mjs';
import { createInterruptibleRunner } from './interruptible-runner.mjs';
import { resolvePostgresEndpoint } from './postgres-endpoint.mjs';
import { applyLockedPeerDependencies } from './ai-integration-peer-dependencies.mjs';

const root = process.cwd();
const packages = [
  '@ts-foundation/tenant-contracts', '@ts-foundation/tenant-core', '@ts-foundation/tenant-runtime-node',
  '@ts-foundation/tenant-postgres', '@ts-foundation/tenant-nestjs', '@ts-foundation/tenant-fastify', '@ts-foundation/tenant-react',
];
// Docker installed through snap cannot read WSL /tmp; keep the private temp host under HOME.
const temp = mkdtempSync(join(homedir(), '.tsf-ai-integration-'));
chmodSync(temp, 0o700);
const tarballDir = join(temp, 'tarballs');
const hostDir = join(temp, 'host');
mkdirSync(tarballDir, { mode: 0o700 });
mkdirSync(hostDir, { mode: 0o700 });
let sensitiveValues = [];
const runner = createInterruptibleRunner(undefined, { cwd: root });
const run = (command, args, options = {}) => runner.run(command, args, { ...options, redact: redactOutput });
const stop = signal => runner.interrupt(signal);
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

function redactOutput(value) {
  let output = value;
  for (const secret of sensitiveValues) if (secret) output = output.replaceAll(secret, '[REDACTED]');
  return output
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{43}\b/g, '[REDACTED_TOKEN]')
    .replace(/(?:postgres(?:ql)?:\/\/)[^\s"']+/gi, '[REDACTED_DATABASE_URL]')
    .replace(/(?:cookie|set-cookie)\s*:[^\r\n]*/gi, 'cookie: [REDACTED]');
}

async function packWorkspace(name) {
  const packed = await run('npm', ['pack', '--json', '--workspace', name, '--pack-destination', tarballDir], { capture: true, label: `pack ${name}` });
  const result = JSON.parse(packed.stdout);
  const file = result[0]?.filename;
  if (typeof file !== 'string') throw new Error(`PACK_OUTPUT_INVALID:${name}`);
  return join(tarballDir, file);
}

function writeStandalonePackage(tarballs) {
  const original = JSON.parse(readFileSync(join(root, 'examples/nest-postgres/package.json'), 'utf8'));
  const lockfile = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  applyLockedPeerDependencies(original, lockfile.packages);
  for (const [name] of Object.entries(original.dependencies)) {
    if (name.startsWith('@ts-foundation/')) original.dependencies[name] = `file:${tarballs.get(name)}`;
  }
  writeFileSync(join(hostDir, 'package.json'), `${JSON.stringify(original, null, 2)}\n`, { mode: 0o600 });
  mkdirSync(join(hostDir, 'examples'), { mode: 0o700 });
  mkdirSync(join(hostDir, 'tests'), { mode: 0o700 });
  cpSync(join(root, 'examples/nest-postgres'), join(hostDir, 'examples/nest-postgres'), { recursive: true });
  cpSync(join(root, 'tests/ai-integration'), join(hostDir, 'tests/ai-integration'), { recursive: true });
  mkdirSync(join(hostDir, 'scripts'), { mode: 0o700 });
  cpSync(join(root, 'scripts/prepare-ai-integration.mjs'), join(hostDir, 'scripts/prepare-ai-integration.mjs'), { recursive: true });
  cpSync(join(root, 'tsconfig.ai-integration.json'), join(hostDir, 'tsconfig.ai-integration.json'));
}

function assertPackageOnlySample(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) assertPackageOnlySample(path);
    else if (entry.isFile() && entry.name.endsWith('.ts')) {
      const source = readFileSync(path, 'utf8');
      if (/from\s+['"](?:\.\.\/)+(?:packages|tests)\//.test(source)
        || /@ts-foundation\/[a-z-]+\/(?:src|tests)\//.test(source)) {
        throw new Error('AI_INTEGRATION_WORKSPACE_SOURCE_IMPORT');
      }
    }
  }
}

function assertInstalledTarballsOnly() {
  const nodeModules = realpathSync(join(hostDir, 'node_modules'));
  for (const name of packages) {
    const path = join(hostDir, 'node_modules', ...name.split('/'));
    if (lstatSync(path).isSymbolicLink() || !realpathSync(path).startsWith(`${nodeModules}/`)) {
      throw new Error('AI_INTEGRATION_WORKSPACE_PACKAGE_LINK');
    }
  }
}

async function main() {
  try {
    await runIntegration();
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    rmSync(temp, { recursive: true, force: true });
  }
}

async function runIntegration() {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor !== 22) throw new Error('AI_INTEGRATION_REQUIRES_NODE_22');
  await run('npm', ['run', 'build'], { label: 'build packages before packing' });
  const tarballs = new Map();
  for (const name of packages) tarballs.set(name, await packWorkspace(name));
  writeStandalonePackage(tarballs);
  assertPackageOnlySample(join(hostDir, 'examples/nest-postgres/src'));
  const project = `tsf-ai-${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const sentinel = `${project}-sentinel`;
  const composeFile = join(hostDir, 'examples/nest-postgres/compose.yaml');
  const adminPassword = randomBytes(24).toString('base64url');
  const runtimePassword = randomBytes(24).toString('base64url');
  sensitiveValues = [adminPassword, runtimePassword];
  const composeEnv = { ...process.env, EXAMPLE_POSTGRES_PASSWORD: adminPassword, EXAMPLE_RUNTIME_PASSWORD: runtimePassword };
  let operationError;
  await run('npm', ['install', '--no-audit', '--no-fund', ...[...tarballs.values()].map(path => `file:${path}`)], { cwd: hostDir, env: composeEnv, label: 'install package tarballs in clean host' });
  assertInstalledTarballsOnly();
  const typecheck = await run('node', ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'examples/nest-postgres/tsconfig.json'], { cwd: hostDir, env: composeEnv, capture: true, label: 'strict sample typecheck' });
  const integrationTypecheck = await run('node', ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.ai-integration.json'], { cwd: hostDir, env: composeEnv, capture: true, label: 'strict integration typecheck' });
  const composeRun = (command, args) => run(command, args, { cwd: hostDir, env: composeEnv, label: 'clean up isolated Compose project', cleanup: true });
  await withComposeProject(sentinel, composeFile, composeRun, async sentinelBase => {
    await run('docker', [...sentinelBase, 'up', '-d', '--wait'], { cwd: hostDir, env: composeEnv, label: 'start sentinel Compose project' });
    try {
      await withComposeProject(project, composeFile, composeRun, async base => {
        await run('docker', [...base, 'up', '-d', '--wait'], { cwd: hostDir, env: composeEnv, label: 'start isolated PostgreSQL host' });
        const [operatingSystem, containerId, portOutput] = await Promise.all([
          run('docker', ['info', '--format', '{{.OperatingSystem}}'], { cwd: hostDir, env: composeEnv, capture: true, label: 'detect Docker host' }),
          run('docker', [...base, 'ps', '-q', 'postgres'], { cwd: hostDir, env: composeEnv, capture: true, label: 'resolve PostgreSQL container' }),
          run('docker', [...base, 'port', 'postgres', '5432'], { cwd: hostDir, env: composeEnv, capture: true, label: 'resolve isolated PostgreSQL port' }),
        ]);
        const networkAddresses = JSON.parse((await run('docker', ['inspect', '--format', '{{json .NetworkSettings.Networks}}', containerId.stdout.trim()], {
          cwd: hostDir, env: composeEnv, capture: true, label: 'resolve PostgreSQL network addresses',
        })).stdout.trim());
        const publishedEndpoint = portOutput.stdout.trim();
        const endpoint = resolvePostgresEndpoint(operatingSystem.stdout.trim(), networkAddresses, publishedEndpoint, `${project}_default`);
        const adminUrl = `postgres://postgres:${adminPassword}@${endpoint.host}:${endpoint.port}/foundation`;
        const businessAdminUrl = `postgres://postgres:${adminPassword}@${endpoint.host}:${endpoint.port}/tenant_data`;
        const runtimeUrl = `postgres://example_runtime:${runtimePassword}@${endpoint.host}:${endpoint.port}/tenant_data`;
        sensitiveValues.push(adminUrl, businessAdminUrl, runtimeUrl);
        const env = { ...composeEnv, DATABASE_URL: adminUrl, TENANT_DATA_ADMIN_DATABASE_URL: businessAdminUrl,
          TENANT_DATA_DATABASE_URL: runtimeUrl, EXAMPLE_DATA_SOURCE_ID: 'example-orders-source' };
        await run('node', ['scripts/prepare-ai-integration.mjs'], { cwd: hostDir, env, label: 'prepare clean-host database from package migrations' });
        const result = await run('node', ['--import', 'tsx', '--test', 'tests/ai-integration/nest-postgres-example.spec.ts'], { cwd: hostDir, env, capture: true, label: 'AI clean-host integration tests' });
        const output = result.stdout + result.stderr;
        if ([adminPassword, runtimePassword, adminUrl, runtimeUrl].some(secret => output.includes(secret))
          || /Bearer\s+[A-Za-z0-9_-]{43}/.test(output)
          || /(?:cookie|set-cookie)\s*:/i.test(output)) {
          throw new Error('AI_INTEGRATION_SECRET_OUTPUT_DETECTED');
        }
        process.stdout.write(typecheck.stdout + typecheck.stderr + integrationTypecheck.stdout + integrationTypecheck.stderr + output);
      });
    } catch (error) { operationError = error; }
    const sentinelState = await run('docker', [...sentinelBase, 'ps', '-q', 'postgres'], { cwd: hostDir, env: composeEnv, capture: true, label: 'verify sentinel project survived cleanup' });
    if (!sentinelState.stdout.trim()) throw new Error('AI_INTEGRATION_SENTINEL_WAS_REMOVED');
    if (operationError) throw operationError;
    if (runner.interrupted) throw new Error(`AI_INTEGRATION_INTERRUPTED:${runner.interrupted}`);
  });
}

main().catch(error => {
  const output = typeof error?.stdout === 'string' || typeof error?.stderr === 'string'
    ? redactOutput(`${error.stdout ?? ''}${error.stderr ?? ''}`).trim()
    : '';
  if (output) process.stderr.write(`${output}\n`);
  process.stderr.write(`${error instanceof Error ? error.message : 'AI_INTEGRATION_FAILED'}\n`);
  process.exitCode = runner.interrupted ? 130 : 1;
});
