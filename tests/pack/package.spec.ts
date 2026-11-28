import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const publishableWorkspaces = ['tenant-core', 'tenant-contracts', 'tenant-postgres', 'tenant-runtime-node', 'tenant-nestjs', 'tenant-fastify', 'tenant-react'];
const packageKeywords: Record<string, string> = {
  'tenant-core': 'tenant-core',
  'tenant-contracts': 'openapi',
  'tenant-postgres': 'postgresql',
  'tenant-runtime-node': 'nodejs',
  'tenant-nestjs': 'nestjs',
  'tenant-fastify': 'fastify',
  'tenant-react': 'react',
};
const publicDocumentation = ['quickstart', 'api-reference', 'ai-agent-integration'];

function containsPackageInstallCommand(text: string): boolean {
  return /\b(?:npm\s+(?:install|i)|pnpm\s+add|yarn\s+add)\b/i.test(text);
}

function isExpectedPackFile(workspace: string, path: string): boolean {
  if (['package.json', 'LICENSE', 'README.md'].includes(path)) return true;
  if (workspace === 'tenant-contracts' && path === 'dist/openapi.json') return true;
  if (workspace === 'tenant-react' && path === 'dist/styles.css') return true;
  if (path.startsWith('dist/')) {
    const output = path.slice('dist/'.length);
    const suffix = ['.d.ts', '.js'].find(candidate => output.endsWith(candidate));
    if (!suffix) return false;
    const source = output.slice(0, -suffix.length);
    return ['.ts', '.tsx'].some(extension =>
      existsSync(new URL(`../../packages/${workspace}/src/${source}${extension}`, import.meta.url)));
  }
  return workspace === 'tenant-postgres' && /^migrations\/(?:data-plane\/)?\d{3}[a-z]*-[a-z0-9-]+\.sql$/i.test(path);
}

test('publishable packages contain only the build, package page, manifest and license', () => {
  for (const workspace of publishableWorkspaces) {
    const [manifest] = JSON.parse(execFileSync('npm', ['pack', '--workspace', `@ts-foundation/${workspace}`, '--dry-run', '--json'], { encoding: 'utf8' }));
    assert.ok(manifest.files.some((f: { path: string }) => f.path === 'dist/index.js'));
    assert.ok(manifest.files.some((f: { path: string }) => f.path === 'dist/index.d.ts'));
    assert.ok(manifest.files.some((file: { path: string }) => file.path === 'README.md'), `${workspace} must ship its package README`);
    if (workspace === 'tenant-contracts') assert.ok(manifest.files.some((f: { path: string }) => f.path === 'dist/openapi.json'));
    if (workspace === 'tenant-postgres') {
      assert.ok(manifest.files.some((file: { path: string }) => file.path === 'migrations/data-plane/001-effect-commit.sql'));
    }
    assert.ok(manifest.files.some((file: { path: string }) => file.path === 'LICENSE'), `${workspace} must ship its MIT license text`);
    if (workspace === 'tenant-react') assert.ok(manifest.files.some((file: { path: string }) => file.path === 'dist/styles.css'));
    const unexpectedFiles = manifest.files
      .map((file: { path: string }) => file.path)
      .filter((path: string) => !isExpectedPackFile(workspace, path));
    assert.deepEqual(unexpectedFiles, [], `${workspace} package contains files outside source-derived outputs: ${unexpectedFiles.join(', ')}`);
  }
});

test('publishable packages expose accurate npm discovery metadata', () => {
  const descriptions: string[] = [];
  for (const workspace of publishableWorkspaces) {
    const packageDirectory = `packages/${workspace}`;
    const manifest = JSON.parse(readFileSync(new URL(`../../${packageDirectory}/package.json`, import.meta.url), 'utf8'));
    assert.equal(typeof manifest.description, 'string', `${workspace} needs a package description`);
    assert.ok(manifest.description.trim().length > 0, `${workspace} needs a non-empty package description`);
    descriptions.push(manifest.description.trim());
    assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0 && manifest.keywords.every((keyword: unknown) => typeof keyword === 'string' && keyword.trim().length > 0), `${workspace} needs non-empty string keywords`);
    assert.ok(manifest.keywords.some((keyword: string) => keyword.toLowerCase() === packageKeywords[workspace]), `${workspace} needs its package-specific discovery keyword`);
    assert.deepEqual(manifest.repository, {
      type: 'git',
      url: 'https://github.com/erzat1986/ts-foundation.git',
      directory: packageDirectory,
    });
    assert.equal(manifest.homepage, `https://github.com/erzat1986/ts-foundation/blob/main/${packageDirectory}/README.md`);
    assert.deepEqual(manifest.bugs, { url: 'https://github.com/erzat1986/ts-foundation/issues' });
    assert.equal(manifest.version, '0.0.0', `${workspace} remains unpublished in this change`);
    assert.deepEqual(manifest.engines, { node: '>=22' });
    assert.equal(manifest.license, 'MIT');
  }
  assert.equal(new Set(descriptions).size, publishableWorkspaces.length, 'each package needs a distinct description');
});

test('public TypeScript declarations have transitive type dependencies', () => {
  const postgres = JSON.parse(readFileSync(new URL('../../packages/tenant-postgres/package.json', import.meta.url), 'utf8'));
  const react = JSON.parse(readFileSync(new URL('../../packages/tenant-react/package.json', import.meta.url), 'utf8'));
  assert.equal(postgres.dependencies?.['@types/pg'], '8.23.1');
  assert.equal(react.peerDependencies?.['@types/react'], '>=19 <20');
});

test('each package page states release boundaries and links to project documentation', () => {
  for (const workspace of publishableWorkspaces) {
    const packageDirectory = `packages/${workspace}`;
    const readme = readFileSync(new URL(`../../${packageDirectory}/README.md`, import.meta.url), 'utf8');
    assert.match(readme, /not published to npm yet/i, `${workspace} must state its npm release status`);
    assert.match(readme, /Node\.js\s+>=\s*22/i, `${workspace} must state its Node.js requirement`);
    const documentationLink = publicDocumentation.find(page => readme.includes(`https://github.com/erzat1986/ts-foundation/blob/main/docs/${page}.md`));
    assert.ok(documentationLink, `${workspace} must link to a public project guide`);
    assert.ok(readFileSync(new URL(`../../docs/${documentationLink}.md`, import.meta.url)).length > 0, `${workspace} guide link must resolve in the repository`);
    if (workspace === 'tenant-postgres') {
      assert.match(readme, /https:\/\/github\.com\/erzat1986\/ts-foundation\/blob\/main\/examples\/nest-postgres\/README\.md/, 'PostgreSQL package page must link to the migration integration example');
    }
    assert.match(readme, /https:\/\/github\.com\/erzat1986\/ts-foundation\/issues/, `${workspace} must link to the issue tracker`);
    assert.match(readme, /MIT License/i, `${workspace} must state its license`);
    assert.equal(containsPackageInstallCommand(readme), false, `${workspace} must not present an unpublished package as installable`);
    if (workspace === 'tenant-core') {
      assert.match(readme, /Protect the one-time bootstrap entry point separately at the host/i);
    }
  }
});

test('package allowlist rejects stray and stale files inside build directories', () => {
  assert.equal(isExpectedPackFile('tenant-core', 'dist/index.js'), true);
  assert.equal(isExpectedPackFile('tenant-core', 'dist/private-report.md'), false);
  assert.equal(isExpectedPackFile('tenant-core', 'dist/obsolete.js'), false);
  assert.equal(isExpectedPackFile('tenant-postgres', 'migrations/data-plane/001-effect-commit.sql'), true);
  assert.equal(isExpectedPackFile('tenant-postgres', 'migrations/README.md'), false);
});

test('PostgreSQL package source and emitted JavaScript do not expose internal roadmap IDs', () => {
  const source = readFileSync(new URL('../../packages/tenant-postgres/src/route-publisher.ts', import.meta.url), 'utf8');
  const emitted = readFileSync(new URL('../../packages/tenant-postgres/dist/route-publisher.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bM\d{2}\b/);
  assert.doesNotMatch(emitted, /\bM\d{2}\b/);
});

test('package install-command guard catches common package-manager flags', () => {
  assert.equal(containsPackageInstallCommand('npm install --save @ts-foundation/tenant-core'), true);
  assert.equal(containsPackageInstallCommand('npm i -D @ts-foundation/tenant-core'), true);
  assert.equal(containsPackageInstallCommand('npm install fastify @ts-foundation/tenant-core'), true);
  assert.equal(containsPackageInstallCommand('pnpm add -D @ts-foundation/tenant-core'), true);
  assert.equal(containsPackageInstallCommand('yarn add @ts-foundation/tenant-core'), true);
  assert.equal(containsPackageInstallCommand('npm run build'), false);
});

test('tenant-react uses the root workspace build instead of publishing an incomplete package build script', () => {
  const reactPackage = JSON.parse(readFileSync(new URL('../../packages/tenant-react/package.json', import.meta.url), 'utf8'));
  const rootPackage = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(reactPackage.scripts?.build, undefined);
  assert.match(rootPackage.scripts.build, /tsc -b/);
  assert.match(rootPackage.scripts.build, /packages\/tenant-react\/scripts\/copy-style\.mjs/);
});

test('tenant-react declares react-dom as a runtime peer dependency', () => {
  const reactPackage = JSON.parse(readFileSync(new URL('../../packages/tenant-react/package.json', import.meta.url), 'utf8'));
  assert.equal(reactPackage.peerDependencies?.['react-dom'], '>=19 <20');
});
