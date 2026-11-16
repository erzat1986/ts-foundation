import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('publishable packages contain only the build, manifest and license', () => {
  for (const workspace of ['tenant-core', 'tenant-contracts', 'tenant-postgres', 'tenant-runtime-node']) {
    const [manifest] = JSON.parse(execFileSync('npm', ['pack', '--workspace', `@ts-foundation/${workspace}`, '--dry-run', '--json'], { encoding: 'utf8' }));
    assert.ok(manifest.files.some((f: { path: string }) => f.path === 'dist/index.js'));
    assert.ok(manifest.files.some((f: { path: string }) => f.path === 'dist/index.d.ts'));
    assert.ok(manifest.files.every((f: { path: string }) => f.path.startsWith('dist/') || (workspace === 'tenant-postgres' && f.path.startsWith('migrations/')) || ['package.json', 'LICENSE'].includes(f.path)));
  }
});
