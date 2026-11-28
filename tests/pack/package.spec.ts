import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

test('publishable packages contain only the build, manifest and license', () => {
  for (const workspace of ['tenant-core', 'tenant-contracts', 'tenant-postgres', 'tenant-runtime-node', 'tenant-nestjs', 'tenant-fastify', 'tenant-react']) {
    const [manifest] = JSON.parse(execFileSync('npm', ['pack', '--workspace', `@ts-foundation/${workspace}`, '--dry-run', '--json'], { encoding: 'utf8' }));
    assert.ok(manifest.files.some((f: { path: string }) => f.path === 'dist/index.js'));
    assert.ok(manifest.files.some((f: { path: string }) => f.path === 'dist/index.d.ts'));
    if (workspace === 'tenant-contracts') assert.ok(manifest.files.some((f: { path: string }) => f.path === 'dist/openapi.json'));
    if (workspace === 'tenant-postgres') {
      assert.ok(manifest.files.some((file: { path: string }) => file.path === 'migrations/data-plane/001-effect-commit.sql'));
    }
    assert.ok(manifest.files.some((file: { path: string }) => file.path === 'LICENSE'), `${workspace} must ship its MIT license text`);
    if (workspace === 'tenant-react') assert.ok(manifest.files.some((file: { path: string }) => file.path === 'dist/styles.css'));
    assert.ok(manifest.files.every((f: { path: string }) => f.path.startsWith('dist/') || (workspace === 'tenant-postgres' && f.path.startsWith('migrations/')) || ['package.json', 'LICENSE'].includes(f.path)));
  }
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
