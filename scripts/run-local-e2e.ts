import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import { createE2EVitePlugin } from '../tests/e2e-host/vite-plugin.js';
import { startE2ENestHost } from '../tests/e2e-host/application.js';
import { tenantE2EFixtureEnvironment } from '../tests/e2e-host/manifest.js';
import { localComposeDownArgs, withE2ECleanup } from '../tests/e2e-host/lifecycle.js';
import { seedTenantE2E } from '../tests/e2e-host/seed.js';
import { createPgFixture } from '../tests/pg/fixture.js';
import { npmInvocation } from './npm-invocation.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const project = `tsf-tenant-e2e-${randomUUID().slice(0, 8)}`;
const compose = ['compose', '-p', project, '-f', resolve(root, 'compose.test.yaml')];
let activeChild: ReturnType<typeof spawn> | undefined;
let interrupted = false;

const onSignal = (signal: NodeJS.Signals) => {
  interrupted = true;
  activeChild?.kill(signal);
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

let fixture: Awaited<ReturnType<typeof createPgFixture>> | undefined;
let nest: Awaited<ReturnType<typeof startE2ENestHost>> | undefined;
let vite: Awaited<ReturnType<typeof createServer>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let tempDirectory: string | undefined;
let failure: unknown;

try {
  await withE2ECleanup(execute, [
    async () => { await browser?.close(); },
    async () => { await vite?.close(); },
    async () => { await nest?.close(); },
    async () => { await fixture?.close(); },
    async () => {
      const cleanupArgs = localComposeDownArgs(project, resolve(root, 'compose.test.yaml'));
      const cleanup = await run('docker', cleanupArgs, process.env, true);
      if (cleanup !== 0) throw new Error('LOCAL_E2E_COMPOSE_CLEANUP_FAILED');
    },
    async () => { if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true }); },
  ]);
} catch (error) {
  failure = error;
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  if (failure) {
    process.stderr.write(`Local E2E failed: ${failure instanceof Error ? failure.message : 'unknown error'}\n`);
    process.exitCode = interrupted ? 130 : 1;
  }
}

async function execute(): Promise<void> {
  const npm = npmInvocation(['run', 'build'], process.env);
  await run(npm.command, npm.args, process.env);
  process.env['TS_FOUNDATION_TEST_PROJECT'] = project;
  await run('docker', [...compose, 'up', '-d', '--wait'], process.env);
  fixture = await createPgFixture();
  const seeded = await seedTenantE2E(fixture.pool);
  await seeded.verify();
  const secretRefPrefix = 'opaque-' + randomUUID();
  nest = await startE2ENestHost(fixture.pool, {
    subjectId: seeded.session.subjectId,
    initialTenantId: seeded.fixtures.SCOPE_SWITCH_SOURCE_ID,
    secretRefs: {
      CONFIG: secretRefPrefix + '-config',
      DATA_SOURCE: secretRefPrefix + '-datasource',
      THIRD_PARTY_MAPPING: secretRefPrefix + '-third-mapping',
    },
    profiles: {
      'scope-switcher': {
        subjectId: seeded.scopeSwitcherSubjectId,
        initialTenantId: seeded.fixtures.SCOPE_SWITCH_SOURCE_ID,
      },
    },
  });
  vite = await createServer({
    configFile: false,
    root: resolve(root, 'examples/nest-react/web'),
    plugins: [react(), createE2EVitePlugin(nest.url)],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    preview: { host: '127.0.0.1' },
    logLevel: 'error',
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('LOCAL_E2E_VITE_LOOPBACK_LISTENER_MISSING');
  const baseURL = `http://127.0.0.1:${address.port}`;
  tempDirectory = await mkdtemp(resolve(tmpdir(), 'ts-foundation-e2e-'));
  await chmod(tempDirectory, 0o700);
  const storageState = resolve(tempDirectory, 'storage-state.json');
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  const signIn = await page.evaluate(async () => fetch('/_e2e/sign-in', { method: 'POST', credentials: 'same-origin' }).then(response => response.ok));
  if (!signIn) throw new Error('LOCAL_E2E_SESSION_INITIALIZATION_FAILED');
  await context.storageState({ path: storageState });
  await chmod(storageState, 0o600);
  await context.close();
  await browser.close();
  browser = undefined;

  const environment = {
    ...process.env,
    ...tenantE2EFixtureEnvironment(seeded.fixtures),
    TENANT_E2E_MODE: 'local',
    TENANT_E2E_BASE_URL: baseURL,
    TENANT_E2E_STORAGE_STATE: storageState,
    TENANT_E2E_OUTPUT_DIR: resolve(tempDirectory, 'test-results'),
    TENANT_E2E_REPORT_DIR: resolve(tempDirectory, 'playwright-report'),
    TS_FOUNDATION_TEST_PROJECT: project,
  };
  await runHostUnitTests(environment);
  await run(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', ...process.argv.slice(2)], environment);
}

async function runHostUnitTests(environment: NodeJS.ProcessEnv): Promise<void> {
  const files = (await readdir(resolve(root, 'tests/e2e-host'))).filter(file => file.endsWith('.spec.ts')).sort();
  if (!files.length) throw new Error('LOCAL_E2E_HOST_TESTS_MISSING');
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  let isolationFlag: string | undefined;
  if (nodeMajor > 23 || (nodeMajor === 23 && nodeMinor >= 6)) {
    isolationFlag = '--test-isolation=none';
  } else if ((nodeMajor === 22 && nodeMinor >= 8) || nodeMajor === 23) {
    isolationFlag = '--experimental-test-isolation=none';
  }
  if (!isolationFlag) throw new Error('LOCAL_E2E_HOST_TESTS_REQUIRE_NODE_22_8_OR_NEWER');
  for (const file of files) {
    await run(process.execPath, [isolationFlag, '--import', 'tsx', '--test', `tests/e2e-host/${file}`], environment);
  }
}

async function run(command: string, args: string[], environment: NodeJS.ProcessEnv, allowFailure = false): Promise<number> {
  if (interrupted && !allowFailure) throw new Error('LOCAL_E2E_INTERRUPTED');
  const child = spawn(command, args, { cwd: root, env: environment, stdio: 'inherit' });
  activeChild = child;
  const code = await new Promise<number>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode, signal) => resolveExit(signal ? 128 : exitCode ?? 1));
  });
  if (activeChild === child) activeChild = undefined;
  if (!allowFailure && code !== 0) throw new Error(`LOCAL_E2E_COMMAND_FAILED:${command}`);
  return code;
}
